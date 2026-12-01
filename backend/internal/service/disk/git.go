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
	// blocked says why a checkout's git state was not read.
	blocked map[string]string
}

func newGitReader(onRun func(string)) *gitReader {
	return &gitReader{onRun: onRun, blocked: map[string]string{}}
}

// run runs git in the checkout at dir. Optional locks stay off so that even
// `git status` writes nothing, a missing object is never fetched, and no file
// monitor is started.
func (g *gitReader) run(ctx context.Context, dir, stdin string, args ...string) (string, error) {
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
	// `git status` enters a checked-out submodule under that one's own config,
	// which is outside the trust boundary.
	index, err := g.run(ctx, dir, "", "ls-files", "--stage", "-z")
	if err != nil {
		return state
	}
	for _, entry := range strings.Split(index, "\x00") {
		_, path, found := strings.Cut(entry, "\t")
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
	if inMerged, unpushed, err := g.pushed(ctx, dir, mergedHeads); err == nil {
		state.inMergedPR, state.Unpushed, state.UnpushedUnknown = inMerged, unpushed, false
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
