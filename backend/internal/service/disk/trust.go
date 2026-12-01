package disk

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// Trust boundary of the disk report.
//
// Git obeys the config of the repository it runs in, and that config can name
// programs. The report does not try to judge a config; it runs git only where AO
// already runs it every day:
//
//   - the main checkout of a registered project, to list its worktrees, and
//   - a worktree that this repository lists itself, whose git directory is the
//     repository's own .git/worktrees/<name> and points back at that worktree.
//
// Every other directory (a temporary clone, an unknown folder) gets no git
// process: it is measured only and its git state is unknown. Unknown is never
// safe to remove.
//
// AO itself sets extensions.worktreeConfig (gitworktree.enableWorktreeConfig),
// so the flag alone is fine. AO never writes the per-worktree file, so a
// config.worktree that is not empty, is a link or junction, or cannot be read
// makes that worktree unknown.
//
// A change between these checks and the git call stays inside the same trust as
// AO's everyday git calls in that worktree.

// maxPointer bounds the one-line files that tie a worktree to its repository.
const maxPointer = 1 << 16

// trustWorktree says why git must not run in dir, which the repository at repo
// lists as one of its worktrees; nil means it may.
func trustWorktree(repo, dir string) error {
	gitDir, commonDir, err := gitDirs(dir)
	if err != nil {
		return fmt.Errorf("its git directory cannot be read: %w", err)
	}
	_, projectCommon, err := gitDirs(repo)
	if err != nil {
		return fmt.Errorf("the git directory of the project cannot be read: %w", err)
	}
	if !samePath(commonDir, projectCommon) || !samePath(filepath.Dir(gitDir), filepath.Join(projectCommon, "worktrees")) {
		return errors.New("it does not belong to the project's repository")
	}
	back, err := readPointer(filepath.Join(gitDir, "gitdir"))
	if err != nil || !samePath(resolveFrom(gitDir, back), filepath.Join(dir, ".git")) {
		return errors.New("the project's repository records another directory for it")
	}
	return noWorktreeSettings(filepath.Join(gitDir, "config.worktree"))
}

// noWorktreeSettings accepts a missing or empty config.worktree. It reads the
// file itself and runs nothing.
func noWorktreeSettings(path string) error {
	info, err := os.Lstat(path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return nil
	case err != nil:
		return fmt.Errorf("its config.worktree cannot be read: %w", err)
	case !info.Mode().IsRegular():
		return errors.New("its config.worktree is not a regular file")
	}
	file, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("its config.worktree cannot be read: %w", err)
	}
	defer func() { _ = file.Close() }()
	switch n, err := file.Read(make([]byte, 1)); {
	case n > 0:
		return errors.New("it has its own settings in config.worktree")
	case !errors.Is(err, io.EOF):
		return fmt.Errorf("its config.worktree cannot be read: %w", err)
	}
	return nil
}

// gitDirs finds a checkout's git directory and the one it shares, without git.
func gitDirs(dir string) (gitDir, commonDir string, err error) {
	dotGit := filepath.Join(dir, ".git")
	info, err := os.Stat(dotGit)
	if err != nil {
		return "", "", err
	}
	gitDir = dotGit
	if !info.IsDir() {
		pointer, err := readPointer(dotGit)
		if err != nil {
			return "", "", err
		}
		target, ok := strings.CutPrefix(pointer, "gitdir:")
		if !ok {
			return "", "", errors.New(".git does not name a git directory")
		}
		gitDir = resolveFrom(dir, target)
	}
	shared, err := readPointer(filepath.Join(gitDir, "commondir"))
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return gitDir, gitDir, nil
	case err != nil:
		return "", "", err
	}
	return gitDir, resolveFrom(gitDir, shared), nil
}

func readPointer(path string) (string, error) {
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Size() > maxPointer {
		return "", fmt.Errorf("%s is not a small regular file", path)
	}
	data, err := os.ReadFile(path)
	return strings.TrimSpace(string(data)), err
}

// resolveFrom reads a path git wrote, which may be relative to base.
func resolveFrom(base, target string) string {
	target = filepath.FromSlash(strings.TrimSpace(target))
	if filepath.IsAbs(target) {
		return target
	}
	return filepath.Join(base, target)
}

// samePath compares two names of one file or directory.
func samePath(a, b string) bool { return pathKey(resolved(a)) == pathKey(resolved(b)) }
