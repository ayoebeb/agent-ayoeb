package diskguard

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// discardedName holds folders that were moved aside and wait to be unlinked,
// the same rename-first teardown as worktrees (gitworktree/discard.go).
const discardedName = ".discarded"

// SessionTempDir owns <data dir>/temp, one folder per worker session.
type SessionTempDir struct {
	root   string
	remove func(ctx context.Context, path string) error
	logger *slog.Logger
	// renameAttempts covers Windows releasing a stopped agent's handles late.
	renameAttempts int
	renameBackoff  time.Duration
	wg             sync.WaitGroup
}

// NewSessionTempDir builds the owner of <dataDir>/temp. remove unlinks a tree
// without following junctions or symlinks.
func NewSessionTempDir(dataDir string, remove func(context.Context, string) error, logger *slog.Logger) *SessionTempDir {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	t := &SessionTempDir{
		root:           filepath.Join(dataDir, "temp"),
		remove:         remove,
		logger:         logger,
		renameAttempts: 5,
		renameBackoff:  200 * time.Millisecond,
	}
	t.sweep()
	return t
}

func (t *SessionTempDir) path(session string) (string, error) {
	if session == "" || strings.HasPrefix(session, ".") || strings.ContainsAny(session, `/\:`) {
		return "", fmt.Errorf("session temp: unusable session id %q", session)
	}
	return filepath.Join(t.root, session), nil
}

// plainDir reports whether path is a real directory, not a link or junction.
func plainDir(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("session temp: %s is a link or file, not a directory", path)
	}
	return nil
}

// Ensure creates the session's temp folder and returns it.
func (t *SessionTempDir) Ensure(session string) (string, error) {
	dir, err := t.path(session)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if err := errors.Join(plainDir(t.root), plainDir(dir)); err != nil {
		return "", err
	}
	return dir, nil
}

// checkoutIn returns the first git worktree or clone found under dir, "" when
// there is none. Links and junctions are not followed.
func checkoutIn(dir string) (string, error) {
	var found string
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if strings.EqualFold(d.Name(), ".git") {
			found = filepath.Dir(path)
			return fs.SkipAll
		}
		return nil
	})
	return found, err
}

// Discard removes an ended session's temp folder. A folder holding a git
// checkout stays: workers may make a lab there, and its uncommitted or unpushed
// work must not be lost. Otherwise it moves the folder aside first: a rename
// that fails means something still has a file or directory in there open, and
// the folder is then left exactly as it was.
func (t *SessionTempDir) Discard(session string) error {
	dir, err := t.path(session)
	if err != nil {
		return err
	}
	if err := plainDir(dir); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	if err := plainDir(t.root); err != nil {
		return err
	}
	checkout, err := checkoutIn(dir)
	if err != nil {
		return fmt.Errorf("session temp: %s could not be checked, left in place: %w", dir, err)
	}
	if checkout != "" {
		return fmt.Errorf("session temp: %s holds a git checkout (%s), left in place so no work is lost", dir, checkout)
	}
	trash := filepath.Join(t.root, discardedName)
	if err := os.MkdirAll(trash, 0o700); err != nil {
		return err
	}
	if err := plainDir(trash); err != nil {
		return err
	}
	moved := filepath.Join(trash, fmt.Sprintf("%s-%d", session, time.Now().UnixNano()))
	for attempt := 1; ; attempt++ {
		if err = os.Rename(dir, moved); err == nil {
			break
		}
		if attempt >= t.renameAttempts {
			return fmt.Errorf("session temp: %s is in use, left in place: %w", dir, err)
		}
		time.Sleep(t.renameBackoff)
	}
	t.removeInBackground(moved, dir)
	return nil
}

func (t *SessionTempDir) removeInBackground(path, origin string) {
	t.wg.Add(1)
	go func() {
		defer t.wg.Done()
		if err := t.remove(context.Background(), path); err != nil {
			t.logger.Warn("session temp: could not remove folder", "path", path, "was", origin, "error", err)
			return
		}
		t.logger.Info("session temp: removed folder", "path", origin)
	}()
}

// sweep finishes removals a previous daemon did not get to.
func (t *SessionTempDir) sweep() {
	trash := filepath.Join(t.root, discardedName)
	if plainDir(t.root) != nil || plainDir(trash) != nil {
		return
	}
	entries, err := os.ReadDir(trash)
	if err != nil {
		return
	}
	for _, entry := range entries {
		path := filepath.Join(trash, entry.Name())
		t.removeInBackground(path, path)
	}
}

// Wait blocks until scheduled removals finish. For tests.
func (t *SessionTempDir) Wait() { t.wg.Wait() }
