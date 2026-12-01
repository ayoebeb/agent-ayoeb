package diskguard

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"
)

// LogRotationFlagPath is the file the desktop app reads before it rotates
// daemon.log (frontend/src/main/daemon-log.ts): <aoHome>/daemon-log-rotation,
// next to the data dir like daemon.log itself. The app starts before the daemon
// and cannot read its database, so the daemon mirrors the setting here.
func LogRotationFlagPath(dataDir string) string {
	return filepath.Join(filepath.Dir(filepath.Clean(dataDir)), "daemon-log-rotation")
}

// WriteLogRotationFlag mirrors the "rotate daemon.log" setting. Off is no file at
// all, which the app also reads as off, so a flag that cannot be written leaves
// rotation off rather than on. Turning it off that cannot be done is logged.
func WriteLogRotationFlag(dataDir string, on bool, logger *slog.Logger) {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	path := LogRotationFlagPath(dataDir)
	if !on {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			logger.Warn("daemon.log rotation: could not switch the flag off; the desktop app may keep rotating", "path", path, "error", err)
		}
		return
	}
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		logger.Warn("daemon.log rotation: flag path is not a plain file; rotation stays off", "path", path)
		return
	}
	partial := path + ".tmp"
	err := os.WriteFile(partial, []byte("on\n"), 0o600)
	if err == nil {
		err = os.Rename(partial, path)
	}
	if err != nil {
		_ = os.Remove(partial)
		logger.Warn("daemon.log rotation: could not write the flag; rotation stays off", "path", path, "error", err)
	}
}
