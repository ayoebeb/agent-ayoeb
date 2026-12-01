// Package diskguard keeps AO from filling the disk: a temp folder per worker
// session, and a minimum of free space before a new worktree is created. It
// removes nothing; what a cleanup would remove is only reported (service/disk).
package diskguard

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// SessionTempMarker is the file AO puts in every session temp folder it creates.
// A folder without it, or with another session's id in it, was not made by AO
// for that session.
const SessionTempMarker = ".ao-session-temp"

// SessionTempDir owns <data dir>/temp, one folder per worker session. It only
// creates folders.
type SessionTempDir struct {
	root string
}

// NewSessionTempDir builds the owner of <dataDir>/temp.
func NewSessionTempDir(dataDir string) *SessionTempDir {
	return &SessionTempDir{root: filepath.Join(dataDir, "temp")}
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

// OwnedBy reports whether dir carries AO's marker for this session.
func OwnedBy(dir, session string) bool {
	marker := filepath.Join(dir, SessionTempMarker)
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
		// Exclusive, so a link planted in the new folder is never written through.
		marker, err := os.OpenFile(filepath.Join(dir, SessionTempMarker), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return "", err
		}
		_, err = marker.WriteString(session + "\n")
		if closeErr := marker.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			return "", err
		}
	case errors.Is(err, os.ErrExist):
		if err := plainDir(dir); err != nil {
			return "", err
		}
		if !OwnedBy(dir, session) {
			return "", fmt.Errorf("session temp: %s exists but AO did not create it", dir)
		}
	default:
		return "", err
	}
	return dir, nil
}
