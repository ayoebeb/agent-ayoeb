package disk

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// remoteTimeout bounds one ls-remote, so an unreachable remote ends as unknown.
const remoteTimeout = 20 * time.Second

// gitReader runs read-only git commands. In a checkout it runs none until the
// checkout's own config has been read and found harmless, and then without the
// system and global config, so nothing configured runs. Only the question to the
// remote uses the user's own config, from outside every repository.
type gitReader struct {
	// neutral is a directory outside every repository.
	neutral string
	// trust says whether a remote address may be asked, and how.
	trust func(string) (string, bool)
	repos map[string]repoCheck
	// remotes caches ls-remote per trusted address.
	remotes map[string]remoteRefs
	// userSettings are the harmless ones of the user's config that change what
	// git reports as a change; nil until read.
	userSettings map[string]string
	// blocked says why a checkout's git state was not read.
	blocked map[string]string
}

type repoCheck struct {
	config repoConfig
	err    error
}

type remoteRefs struct {
	shas []string
	err  error
}

func newGitReader(neutral string, trust func(string) (string, bool)) *gitReader {
	return &gitReader{
		neutral: neutral, trust: trust,
		repos: map[string]repoCheck{}, remotes: map[string]remoteRefs{}, blocked: map[string]string{},
	}
}

var githubAddress = regexp.MustCompile(`^(?:(?i:https://(?:[^/@#?]+@)?github\.com/)|(git@github\.com:|ssh://git@github\.com/))` +
	`([A-Za-z0-9_][A-Za-z0-9_.-]*)/([A-Za-z0-9_.-]+?)(?:\.git)?/?$`)

// githubRemote accepts a github.com address and spells it again, so that what is
// asked is never a checkout's own text.
func githubRemote(address string) (string, bool) {
	m := githubAddress.FindStringSubmatch(address)
	if m == nil {
		return "", false
	}
	if m[1] != "" {
		return "git@github.com:" + m[2] + "/" + m[3] + ".git", true
	}
	return "https://github.com/" + m[2] + "/" + m[3] + ".git", true
}

// environment is the daemon's without the variables drop names.
func environment(drop func(name string) bool, add ...string) []string {
	var env []string
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if !drop(strings.ToUpper(name)) {
			env = append(env, entry)
		}
	}
	return append(env, add...)
}

func (g *gitReader) execute(ctx context.Context, env []string, dir, stdin string, args ...string) (string, error) {
	cmd := aoprocess.CommandContext(ctx, "git", args...)
	cmd.Env, cmd.Dir = env, dir
	lowerCommandPriority(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	// A credential helper that outlives a cancelled git keeps the pipes open.
	cmd.WaitDelay = time.Second
	if err := cmd.Run(); err != nil {
		return stdout.String(), fmt.Errorf("git: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return stdout.String(), nil
}

// outside runs git with the user's own config where no repository's applies.
func (g *gitReader) outside(ctx context.Context, args ...string) (string, error) {
	env := environment(func(name string) bool {
		return name == "GIT_DIR" || name == "GIT_WORK_TREE" || name == "GIT_COMMON_DIR"
	}, "GIT_CEILING_DIRECTORIES="+filepath.Dir(g.neutral), "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=Never")
	return g.execute(ctx, env, g.neutral, "", args...)
}

// check reads the checkout's config once.
func (g *gitReader) check(dir string) (repoConfig, error) {
	key := pathKey(dir)
	checked, ok := g.repos[key]
	if !ok {
		checked.config, checked.err = inspectRepository(dir)
		g.repos[key] = checked
		if checked.err != nil {
			g.blocked[dir] = checked.err.Error()
		}
	}
	return checked.config, checked.err
}

// run runs git in the checkout at dir, if its config allows. Optional locks stay
// off so that even `git status` writes nothing, and a missing object is never
// fetched.
func (g *gitReader) run(ctx context.Context, dir, stdin string, args ...string) (string, error) {
	config, err := g.check(dir)
	if err != nil {
		return "", err
	}
	global := []string{
		"--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=" + os.DevNull,
		"-c", "diff.external=", "-c", "core.longpaths=true",
	}
	for name, value := range g.userConfig(ctx) {
		if !config.sets(name) {
			global = append(global, "-c", name+"="+value)
		}
	}
	env := environment(func(name string) bool { return strings.HasPrefix(name, "GIT_") },
		"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1",
		"GIT_TERMINAL_PROMPT=0")
	return g.execute(ctx, env, "", stdin, append(append(global, "-C", dir), args...)...)
}

// userConfig reads how the user has git treat line endings and ignored files;
// without it a clean checkout can look changed.
func (g *gitReader) userConfig(ctx context.Context) map[string]string {
	if g.userSettings != nil {
		return g.userSettings
	}
	settings := map[string]string{}
	for name, kind := range map[string]string{"core.autocrlf": "--no-type", "core.eol": "--no-type", "core.excludesfile": "--type=path"} {
		if value, err := g.outside(ctx, "config", kind, "--get", name); err == nil {
			settings[name] = strings.TrimSpace(value)
		}
	}
	if ctx.Err() == nil {
		g.userSettings = settings
	}
	return settings
}

// ignored returns the paths, relative to dir, that git ignores and tracks
// nothing under.
func (g *gitReader) ignored(ctx context.Context, dir string, paths []string) (map[string]bool, error) {
	result := map[string]bool{}
	if len(paths) == 0 {
		return result, nil
	}
	out, err := g.run(ctx, dir, strings.Join(paths, "\x00")+"\x00", "check-ignore", "-z", "--stdin")
	var exit *exec.ExitError
	// Exit status 1 means none of them is ignored.
	if err != nil && (!errors.As(err, &exit) || exit.ExitCode() != 1) {
		return nil, err
	}
	for _, path := range strings.Split(out, "\x00") {
		if path != "" {
			result[path] = true
		}
	}
	for start := 0; start < len(paths); {
		end := batchEnd(paths, start)
		batch := paths[start:end]
		start = end
		tracked, err := g.run(ctx, dir, "", append([]string{"--literal-pathspecs", "ls-files", "-z", "--"}, batch...)...)
		if err != nil {
			return nil, err
		}
		for _, file := range strings.Split(tracked, "\x00") {
			for _, path := range batch {
				if file == path || strings.HasPrefix(file, path+"/") {
					delete(result, path)
				}
			}
		}
	}
	return result, nil
}

// batchEnd bounds one command line by count and length; Windows allows 32k.
func batchEnd(paths []string, start int) int {
	end, length := start, 0
	for end < len(paths) && end-start < 100 && (end == start || length+len(paths[end]) < 8000) {
		length += len(paths[end]) + 1
		end++
	}
	return end
}

// state reads the worktree at dir. Whatever cannot be established is unknown.
func (g *gitReader) state(ctx context.Context, dir string) GitState {
	state := GitState{Status: GitUnknown, UnpushedUnknown: true}
	// `git status` enters a checked-out submodule under that one's own config.
	index, err := g.run(ctx, dir, "", "ls-files", "--stage", "-z")
	if err != nil {
		return state
	}
	for _, entry := range strings.Split(index, "\x00") {
		_, path, found := strings.Cut(entry, "	")
		if found && strings.HasPrefix(entry, "160000 ") && hasGit(filepath.Join(dir, filepath.FromSlash(path))) {
			g.blocked[dir] = "it has a checked-out submodule"
			return state
		}
	}
	status, err := g.run(ctx, dir, "", "status", "--porcelain", "-z", "--untracked-files=normal")
	if err != nil {
		return state
	}
	state.Changed, state.Untracked = countStatus(status)
	state.Status = GitClean
	if state.Changed+state.Untracked > 0 {
		state.Status = GitDirty
	}
	branch, err := g.run(ctx, dir, "", "symbolic-ref", "--quiet", "--short", "HEAD")
	if err != nil {
		state.Detached = true
	}
	state.Branch = strings.TrimSpace(branch)
	if unpushed, err := g.unpushed(ctx, dir); err == nil {
		state.Unpushed, state.UnpushedUnknown = unpushed, false
	}
	return state
}

// countStatus counts changed and untracked entries of `status --porcelain -z`.
func countStatus(out string) (changed, untracked int) {
	fields := strings.Split(out, "\x00")
	for i := 0; i < len(fields); i++ {
		if len(fields[i]) < 3 {
			continue
		}
		code := fields[i][:2]
		switch code {
		case "??":
			untracked++
		default:
			changed++
			if code[0] == 'R' || code[0] == 'C' {
				i++ // the original path
			}
		}
	}
	return changed, untracked
}

// unpushed counts the commits on HEAD that no ref the remote advertises
// contains. Remote commits this clone does not have cannot be compared, which
// can only make the count higher.
func (g *gitReader) unpushed(ctx context.Context, dir string) (int, error) {
	head, err := g.run(ctx, dir, "", "rev-parse", "--verify", "HEAD")
	if err != nil {
		return 0, err
	}
	shas, err := g.remoteRefs(ctx, dir)
	if err != nil {
		return 0, err
	}
	head = strings.TrimSpace(head)
	for _, sha := range shas {
		if sha == head {
			return 0, nil
		}
	}
	var exclude strings.Builder
	if len(shas) > 0 {
		present, err := g.run(ctx, dir, strings.Join(shas, "\n")+"\n", "cat-file", "--batch-check=%(objectname)")
		if err != nil {
			return 0, err
		}
		for _, line := range strings.Split(present, "\n") {
			if line = strings.TrimSpace(line); line != "" && !strings.HasSuffix(line, " missing") {
				exclude.WriteString("^" + line + "\n")
			}
		}
	}
	out, err := g.run(ctx, dir, exclude.String(), "rev-list", "--count", head, "--stdin")
	if err != nil {
		return 0, err
	}
	return strconv.Atoi(strings.TrimSpace(out))
}

// remoteURL is the trusted address of the checkout's remote, or "".
func (g *gitReader) remoteURL(dir string) string {
	config, err := g.check(dir)
	if err != nil {
		return ""
	}
	address, ok := g.trust(config.remoteURL())
	if !ok {
		return ""
	}
	return address
}

// remoteRefs asks the remote what it holds, without fetching and without the
// checkout's config.
func (g *gitReader) remoteRefs(ctx context.Context, dir string) ([]string, error) {
	address := g.remoteURL(dir)
	if address == "" {
		return nil, errors.New("no remote that may be asked")
	}
	if cached, ok := g.remotes[address]; ok {
		return cached.shas, cached.err
	}
	shas, err := g.listRemote(ctx, address)
	if ctx.Err() == nil {
		g.remotes[address] = remoteRefs{shas: shas, err: err}
	}
	return shas, err
}

func (g *gitReader) listRemote(ctx context.Context, address string) ([]string, error) {
	bounded, cancel := context.WithTimeout(ctx, remoteTimeout)
	defer cancel()
	refs, err := g.outside(bounded, "ls-remote", address)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	var shas []string
	for _, line := range strings.Split(refs, "\n") {
		sha, _, ok := strings.Cut(line, "\t")
		if ok && !seen[sha] {
			seen[sha] = true
			shas = append(shas, sha)
		}
	}
	return shas, nil
}
