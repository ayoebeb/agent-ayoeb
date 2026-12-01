package diskguard

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/service/disk"
)

// discardedName holds folders that were moved aside and wait to be unlinked,
// the same rename-first teardown as worktrees (gitworktree/discard.go).
const discardedName = ".discarded"

// ownerMarker is the file AO puts in every session temp folder it creates. A
// folder without it, or with another session's id in it, is not AO's to remove.
const ownerMarker = ".ao-session-temp"

// stopMarker is written when AO has confirmed that the session's agent stopped
// (Kill, once the provider said so). Without it a folder is never removed: a
// session that ended on its own, or whose stop failed or could not be confirmed,
// may still have a process using it, and on Unix an open file does not stop a
// rename or unlink. Starting the session again (Ensure) clears it.
const stopMarker = ".ao-stop-confirmed"

// SessionTempOptions are what SessionTempDir needs to decide about a removal.
// Anything left nil makes the answer "keep": a check that cannot be made is a
// failed check.
type SessionTempOptions struct {
	// Remove unlinks a tree without following junctions or symlinks.
	Remove func(ctx context.Context, path string) error
	// AutoClean says whether the user has turned removal on. Off, a removal is a
	// dry run that only logs what it would do.
	AutoClean func(ctx context.Context) (bool, error)
	// Live says whether the session still exists and has not ended.
	Live func(ctx context.Context, session string) (bool, error)
	// Block is disk.RemovalBlock unless a test replaces it.
	Block  func(ctx context.Context, path string) string
	Logger *slog.Logger
}

// SessionTempDir owns <data dir>/temp, one folder per worker session.
type SessionTempDir struct {
	root   string
	opts   SessionTempOptions
	logger *slog.Logger
	// renameAttempts covers Windows releasing a stopped agent's handles late.
	renameAttempts int
	renameBackoff  time.Duration
	wg             sync.WaitGroup

	mu       sync.Mutex
	reported map[string]bool // sessions whose dry run or kept folder is already logged
}

// NewSessionTempDir builds the owner of <dataDir>/temp.
func NewSessionTempDir(dataDir string, opts SessionTempOptions) *SessionTempDir {
	if opts.Block == nil {
		opts.Block = disk.RemovalBlock
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	t := &SessionTempDir{
		root:           filepath.Join(dataDir, "temp"),
		opts:           opts,
		logger:         logger,
		renameAttempts: 5,
		renameBackoff:  200 * time.Millisecond,
		reported:       map[string]bool{},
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

// ownedBy reports whether dir carries AO's marker for this session.
func ownedBy(dir, session string) bool {
	marker := filepath.Join(dir, ownerMarker)
	info, err := os.Lstat(marker)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1024 {
		return false
	}
	raw, err := os.ReadFile(marker)
	return err == nil && strings.TrimSpace(string(raw)) == session
}

// Ensure creates the session's temp folder and returns it. A folder that
// already exists is handed out only when AO made it for this session.
func (t *SessionTempDir) Ensure(session string) (string, error) {
	dir, err := t.path(session)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(t.root, 0o700); err != nil {
		return "", err
	}
	if err := plainDir(t.root); err != nil {
		return "", err
	}
	switch err := os.Mkdir(dir, 0o700); {
	case err == nil:
		if err := os.WriteFile(filepath.Join(dir, ownerMarker), []byte(session+"\n"), 0o600); err != nil {
			return "", err
		}
	case errors.Is(err, os.ErrExist):
		if err := plainDir(dir); err != nil {
			return "", err
		}
		if !ownedBy(dir, session) {
			return "", fmt.Errorf("session temp: %s exists but AO did not create it", dir)
		}
		// The agent is about to run again: an earlier confirmed stop is void.
		if err := os.Remove(filepath.Join(dir, stopMarker)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	default:
		return "", err
	}
	return dir, nil
}

// ConfirmStopped records that the session's agent was confirmed stopped. It
// writes only into a folder AO made for this session.
func (t *SessionTempDir) ConfirmStopped(session string) error {
	dir, err := t.path(session)
	if err != nil {
		return err
	}
	if err := plainDir(dir); errors.Is(err, os.ErrNotExist) {
		return nil // no folder, nothing to protect or remove
	} else if err != nil {
		return err
	}
	if !ownedBy(dir, session) {
		return fmt.Errorf("session temp: %s was not created by AO for this session", dir)
	}
	return os.WriteFile(filepath.Join(dir, stopMarker), []byte(session+"\n"), 0o600)
}

// stopConfirmed reports whether the marker is there and is this session's.
func stopConfirmed(dir, session string) bool {
	marker := filepath.Join(dir, stopMarker)
	info, err := os.Lstat(marker)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1024 {
		return false
	}
	raw, err := os.ReadFile(marker)
	return err == nil && strings.TrimSpace(string(raw)) == session
}

// blocked is why a session's folder at path must stay, "" when it may go. Every
// call asks again: nothing is remembered from an earlier look.
func (t *SessionTempDir) blocked(ctx context.Context, session, path string) string {
	if t.opts.Live == nil {
		return "AO cannot tell whether the session is still live"
	}
	live, err := t.opts.Live(ctx, session)
	switch {
	case err != nil:
		return "AO cannot tell whether the session is still live: " + err.Error()
	case live:
		return "the session is still live"
	}
	if !ownedBy(path, session) {
		return "AO did not create it for this session"
	}
	if !stopConfirmed(path, session) {
		return "AO has no confirmation that the session's agent stopped"
	}
	return t.opts.Block(ctx, path)
}

func (t *SessionTempDir) once(key string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.reported[key] {
		return false
	}
	t.reported[key] = true
	return true
}

func (t *SessionTempDir) autoClean(ctx context.Context) bool {
	if t.opts.AutoClean == nil {
		return false
	}
	on, err := t.opts.AutoClean(ctx)
	return err == nil && on
}

// Discard removes an ended session's temp folder, when the user has turned
// removal on and every check passes: AO made the folder for this session, the
// session is not live, and the folder holds no git checkout, .env or local
// settings file, link or junction, and can be read in full. Otherwise it stays.
// Removal moves the folder aside first: a rename that fails means something
// still has a file or directory in there open, and the folder is then left
// exactly as it was. The checks run again on the moved folder right before it is
// unlinked, and a folder that fails them moves back.
//
// With removal off it only logs what it would remove, and returns nil. A kept
// folder returns an error saying why.
func (t *SessionTempDir) Discard(ctx context.Context, session string) error {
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
	if why := t.blocked(ctx, session, dir); why != "" {
		if t.once("kept:" + session + ":" + why) {
			t.logger.Info("session temp: folder kept", "path", dir, "reason", why)
		}
		return fmt.Errorf("session temp: %s kept: %s", dir, why)
	}
	if !t.autoClean(ctx) {
		if t.once("dry:" + session) {
			t.logger.Info("session temp: dry run, would remove this folder; turn on removal in Settings, General, Storage",
				"path", dir, "session", session)
		}
		return nil
	}
	if t.opts.Remove == nil {
		return fmt.Errorf("session temp: %s kept: no way to remove it", dir)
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
	t.removeInBackground(moved, dir, session)
	return nil
}

// removeInBackground asks once more, on the moved folder, and then unlinks it.
// origin is where it came from, "" when that is unknown (a leftover from an
// earlier daemon); a folder that fails the check goes back there, or stays in
// the discard folder when it cannot.
func (t *SessionTempDir) removeInBackground(path, origin, session string) {
	t.wg.Add(1)
	go func() {
		defer t.wg.Done()
		ctx := context.Background()
		if !t.autoClean(ctx) {
			t.restore(path, origin, "removal was switched off")
			return
		}
		if why := t.blocked(ctx, session, path); why != "" {
			t.restore(path, origin, why)
			return
		}
		t.logger.Info("session temp: removing folder", "path", origin, "moved", path, "session", session)
		if err := t.opts.Remove(ctx, path); err != nil {
			t.logger.Warn("session temp: could not remove folder", "path", path, "was", origin, "error", err)
			return
		}
		t.logger.Info("session temp: removed folder", "path", origin)
	}()
}

func (t *SessionTempDir) restore(path, origin, why string) {
	if origin == "" {
		t.logger.Warn("session temp: folder left in the discard folder", "path", path, "reason", why)
		return
	}
	if _, err := os.Lstat(origin); err == nil || !errors.Is(err, os.ErrNotExist) {
		t.logger.Warn("session temp: folder left in the discard folder, its place is taken", "path", path, "reason", why)
		return
	}
	if err := os.Rename(path, origin); err != nil {
		t.logger.Warn("session temp: folder left in the discard folder", "path", path, "reason", why, "error", err)
		return
	}
	t.logger.Info("session temp: folder kept after the second check", "path", origin, "reason", why)
}

// discardedFolder splits the name a folder was moved to: <session>-<unix nano>.
var discardedFolder = regexp.MustCompile(`^(.+)-\d+$`)

// sweep finishes removals a previous daemon did not get to. Each one goes
// through the same checks, and only while removal is on.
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
		match := discardedFolder.FindStringSubmatch(entry.Name())
		if match == nil || !entry.IsDir() {
			continue
		}
		t.removeInBackground(filepath.Join(trash, entry.Name()), "", match[1])
	}
}

// Wait blocks until scheduled removals finish. For tests.
func (t *SessionTempDir) Wait() { t.wg.Wait() }
