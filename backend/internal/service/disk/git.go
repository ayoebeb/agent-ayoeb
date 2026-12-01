package disk

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"time"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// remoteTimeout bounds one ls-remote, so an unreachable remote ends as unknown.
const remoteTimeout = 20 * time.Second

// gitReader runs read-only git commands in checkouts AO may know nothing about.
// Nothing a repository configures to run (hooks, fsmonitor, an external diff) is
// run, optional locks stay off so that even `git status` writes nothing, and a
// partial clone does not fetch the objects it lacks.
type gitReader struct {
	// remotes caches ls-remote per repository (its common git directory).
	remotes map[string]remoteRefs
}

type remoteRefs struct {
	shas []string
	err  error
}

func newGitReader() *gitReader { return &gitReader{remotes: map[string]remoteRefs{}} }

func (g *gitReader) run(ctx context.Context, dir, stdin string, args ...string) (string, error) {
	global := [...]string{
		"--no-pager", "--no-optional-locks",
		"-c", "core.hooksPath=" + os.DevNull, "-c", "diff.external=", "-c", "core.fsmonitor=false",
		"-c", "core.longpaths=true", "-C", dir,
	}
	argv := make([]string, 0, len(global)+len(args))
	cmd := aoprocess.CommandContext(ctx, "git", append(append(argv, global[:]...), args...)...)
	cmd.Env = append(os.Environ(), "GIT_NO_LAZY_FETCH=1", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=Never")
	lowerCommandPriority(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	// A credential helper that outlives a cancelled git keeps the pipes open.
	cmd.WaitDelay = time.Second
	if err := cmd.Run(); err != nil {
		return stdout.String(), fmt.Errorf("git %s: %w: %s", args[0], err, strings.TrimSpace(stderr.String()))
	}
	return stdout.String(), nil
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

// remoteRefs asks the remote what it holds, without fetching.
func (g *gitReader) remoteRefs(ctx context.Context, dir string) ([]string, error) {
	common, err := g.run(ctx, dir, "", "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return nil, err
	}
	key := pathKey(strings.TrimSpace(common))
	if cached, ok := g.remotes[key]; ok {
		return cached.shas, cached.err
	}
	shas, err := g.listRemote(ctx, dir)
	if ctx.Err() == nil {
		g.remotes[key] = remoteRefs{shas: shas, err: err}
	}
	return shas, err
}

// remoteName is origin, or else the first remote.
func (g *gitReader) remoteName(ctx context.Context, dir string) (string, error) {
	out, err := g.run(ctx, dir, "", "remote")
	if err != nil {
		return "", err
	}
	names := strings.Fields(out)
	if len(names) == 0 {
		return "", errors.New("no remote")
	}
	if slices.Contains(names, "origin") {
		return "origin", nil
	}
	return names[0], nil
}

// remoteURL is where the remote points, or "" when there is none to ask.
func (g *gitReader) remoteURL(ctx context.Context, dir string) string {
	name, err := g.remoteName(ctx, dir)
	if err != nil {
		return ""
	}
	out, err := g.run(ctx, dir, "", "remote", "get-url", name)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}

func (g *gitReader) listRemote(ctx context.Context, dir string) ([]string, error) {
	name, err := g.remoteName(ctx, dir)
	if err != nil {
		return nil, err
	}
	bounded, cancel := context.WithTimeout(ctx, remoteTimeout)
	defer cancel()
	refs, err := g.run(bounded, dir, "", "ls-remote", name)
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
