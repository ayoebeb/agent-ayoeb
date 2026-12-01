package disk

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// gitReader runs read-only git commands, only in worktrees trustWorktree
// accepts (see trust.go).
type gitReader struct {
	// onRun sees the directory of every git command; tests only.
	onRun func(dir string)
	// filters are, per checkout, the arguments that turn its content filters off.
	filters map[string]filtersOff
	// blocked says why a checkout's git state was not read.
	blocked map[string]string
}

func newGitReader(onRun func(string)) *gitReader {
	return &gitReader{onRun: onRun, filters: map[string]filtersOff{}, blocked: map[string]string{}}
}

// block records why dir's git state was not read; the first reason stays.
func (g *gitReader) block(dir, why string) {
	if _, found := g.blocked[dir]; !found {
		g.blocked[dir] = why
	}
}

type filtersOff struct {
	args []string
	err  error
}

var filterCommand = regexp.MustCompile(`^filter\.(.*)\.(?:clean|smudge|process)$`)

// withoutFilters returns the arguments that turn off the content filters
// configured for dir, as found when this is first asked for. `git status` runs a
// filter on a file it has to read again, and a filter can be any program (Git LFS
// writes to its object store). A filtered file may then look changed, which is
// never safe to remove. Listing the names runs no filter. This is no isolation:
// a config edited in the project's own repository while the scan runs is outside
// the threat model, as AO runs git there with that config every day.
func (g *gitReader) withoutFilters(ctx context.Context, dir string) ([]string, error) {
	key := pathKey(dir)
	if off, found := g.filters[key]; found {
		return off.args, off.err
	}
	var off filtersOff
	out, err := g.execute(ctx, dir, "", "config", "--null", "--name-only", "--get-regexp", `^filter\..*\.(clean|smudge|process)$`)
	if err != nil && !exitedOne(err) { // 1: no filter is configured
		off.err = fmt.Errorf("its content filters could not be listed: %w", err)
	}
	seen := map[string]bool{}
	for _, entry := range strings.Split(out, "\x00") {
		m := filterCommand.FindStringSubmatch(entry)
		if off.err != nil || m == nil || seen[m[1]] {
			continue
		}
		name := m[1]
		seen[name] = true
		// `-c name=value` ends the name at the first "=".
		if strings.Contains(name, "=") {
			off.err = fmt.Errorf("its content filter %q cannot be turned off", name)
			continue
		}
		for _, setting := range []string{"clean=", "smudge=", "process=", "required=false"} {
			off.args = append(off.args, "-c", "filter."+name+"."+setting)
		}
	}
	if ctx.Err() == nil {
		g.filters[key] = off
	}
	return off.args, off.err
}

// run runs an inspection command in the checkout at dir, with its content
// filters off.
func (g *gitReader) run(ctx context.Context, dir, stdin string, args ...string) (string, error) {
	off, err := g.withoutFilters(ctx, dir)
	if err != nil {
		g.block(dir, err.Error())
		return "", err
	}
	return g.execute(ctx, dir, stdin, append(slices.Clone(off), args...)...)
}

// execute starts git in dir. Optional locks stay off so that even `git status`
// writes nothing, a missing object is never fetched, and no file monitor is
// started.
func (g *gitReader) execute(ctx context.Context, dir, stdin string, args ...string) (string, error) {
	if g.onRun != nil {
		g.onRun(dir)
	}
	command := append(make([]string, 0, 8+len(args)), "--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.longpaths=true", "-C", dir)
	cmd := aoprocess.CommandContext(ctx, "git", append(command, args...)...)
	// A GIT_ variable of the daemon's could point git somewhere else.
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(strings.ToUpper(entry), "GIT_") {
			cmd.Env = append(cmd.Env, entry)
		}
	}
	cmd.Env = append(cmd.Env, "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1", "GIT_TERMINAL_PROMPT=0")
	lowerCommandPriority(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	// A child that outlives a cancelled git keeps the pipes open.
	cmd.WaitDelay = time.Second
	if err := cmd.Run(); err != nil {
		return stdout.String(), fmt.Errorf("git: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return stdout.String(), nil
}

// exitedOne reports git's "no" answer, as opposed to a failure.
func exitedOne(err error) bool {
	var exit *exec.ExitError
	return errors.As(err, &exit) && exit.ExitCode() == 1
}

// ignored returns the paths, relative to dir, that git ignores and tracks
// nothing under.
func (g *gitReader) ignored(ctx context.Context, dir string, paths []string) (map[string]bool, error) {
	result := map[string]bool{}
	if len(paths) == 0 {
		return result, nil
	}
	out, err := g.run(ctx, dir, strings.Join(paths, "\x00")+"\x00", "check-ignore", "-z", "--stdin")
	// Exit status 1 means none of them is ignored.
	if err != nil && !exitedOne(err) {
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
// mergedHeads are the head commits of the session's merged pull requests.
func (g *gitReader) state(ctx context.Context, dir string, mergedHeads []string) GitState {
	state := GitState{Status: GitUnknown, UnpushedUnknown: true}
	index, err := g.run(ctx, dir, "", "ls-files", "-v", "--stage", "-z")
	if err != nil {
		return state
	}
	if why := unchecked(dir, index); why != "" {
		g.block(dir, why)
		return state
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
	if inMerged, unpushed, err := g.pushed(ctx, dir, mergedHeads); err == nil {
		state.inMergedPR, state.Unpushed, state.UnpushedUnknown = inMerged, unpushed, false
	}
	return state
}

// unchecked says why `git status` would not tell the whole truth about the
// files in the `ls-files -v --stage -z` listing; "" when it would.
func unchecked(dir, index string) string {
	for _, entry := range strings.Split(index, "\x00") {
		meta, path, found := strings.Cut(entry, "\t")
		if !found || len(meta) < 2 {
			continue
		}
		tag, full := meta[0], filepath.Join(dir, filepath.FromSlash(path))
		// A lower-case tag is assume-unchanged, S is skip-worktree.
		if tag == 'S' || (tag >= 'a' && tag <= 'z') {
			if _, err := os.Lstat(full); !errors.Is(err, fs.ErrNotExist) {
				return "it has files git is told not to check"
			}
		}
		// git enters a checked-out submodule under that one's own config, which
		// is outside the trust boundary, and does not look into any other.
		if strings.HasPrefix(meta[2:], "160000 ") {
			entries, err := os.ReadDir(full)
			if (err != nil && !errors.Is(err, fs.ErrNotExist)) || len(entries) > 0 {
				return "it has a submodule with files in it"
			}
		}
	}
	return ""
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

var commitID = regexp.MustCompile(`^(?:[0-9a-f]{40}|[0-9a-f]{64})$`)

// pushed reports whether HEAD is, or is contained in, one of the merged heads,
// and otherwise counts the commits on HEAD that neither a remote-tracking ref
// nor a merged head contains. Only local refs are read; no remote is asked.
func (g *gitReader) pushed(ctx context.Context, dir string, mergedHeads []string) (bool, int, error) {
	head, err := g.run(ctx, dir, "", "rev-parse", "--verify", "HEAD")
	if err != nil {
		return false, 0, err
	}
	head = strings.TrimSpace(head)
	var heads []string
	for _, sha := range mergedHeads {
		if sha = strings.ToLower(sha); commitID.MatchString(sha) {
			heads = append(heads, sha)
		}
	}
	if slices.Contains(heads, head) {
		return true, 0, nil
	}
	present, err := g.commits(ctx, dir, heads)
	if err != nil {
		return false, 0, err
	}
	for _, sha := range present {
		_, err := g.run(ctx, dir, "", "merge-base", "--is-ancestor", head, sha)
		if err == nil {
			return true, 0, nil
		}
		if !exitedOne(err) {
			return false, 0, err
		}
	}
	out, err := g.run(ctx, dir, "", append([]string{"rev-list", "--count", head, "--not", "--remotes"}, present...)...)
	if err != nil {
		return false, 0, err
	}
	count, err := strconv.Atoi(strings.TrimSpace(out))
	return false, count, err
}

// commits returns those of ids this clone has.
func (g *gitReader) commits(ctx context.Context, dir string, ids []string) ([]string, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	out, err := g.run(ctx, dir, strings.Join(ids, "\n")+"\n", "cat-file", "--batch-check=%(objecttype)")
	if err != nil {
		return nil, err
	}
	kinds := strings.Split(strings.TrimSpace(out), "\n")
	var present []string
	for i, id := range ids {
		if i < len(kinds) && strings.TrimSpace(kinds[i]) == "commit" {
			present = append(present, id)
		}
	}
	return present, nil
}
