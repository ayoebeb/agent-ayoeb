package agentlaunch

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// The installed Windows app runs its daemon from a per-build copy,
// <aoHome>/app-bin/<build>/daemon/ao.exe. A session that pinned that folder on
// its PATH keeps it for as long as its agent process lives, so after an update
// `ao` in that chat is the OLD program talking to the NEW daemon. The sessions
// of such a daemon therefore put a folder in the daemon's own data dir first on
// PATH instead, <dataDir>/runtime/ao-current, which holds nothing but a copy of
// the running daemon's ao.exe. Every daemon start refreshes that copy, so the
// folder a chat pinned long ago always serves the current program.
//
// The folder is per data dir, and its copy comes from the daemon that owns the
// data dir: a dev or second daemon with its own data dir fills its own folder
// with its own program and never sees the installed app's.

const stableCopyDirName = "ao-current"

// inStagedAppBin reports whether exe is <anything>/app-bin/<build>/daemon/<exe>,
// the layout the desktop app stages its daemon in (frontend/src/main/daemon-staging.ts).
func inStagedAppBin(exe string) bool {
	build := filepath.Dir(filepath.Dir(exe))
	return strings.EqualFold(filepath.Base(filepath.Dir(exe)), "daemon") &&
		strings.EqualFold(filepath.Base(filepath.Dir(build)), "app-bin")
}

// stableCopyPath is where the refreshed copy of the daemon's ao lives.
func stableCopyPath(dataDir, exe string) string {
	return filepath.Join(dataDir, "runtime", stableCopyDirName, filepath.Base(exe))
}

// refreshStableCopy makes target a copy of source, or leaves it alone when it
// already is one (same size and modified time, the copy keeps the source's
// time). It is safe while target is running: Windows refuses to overwrite or
// delete the image of a running process but lets it be renamed, so a locked
// target is moved aside and the new copy takes its name. Old processes keep
// running from the moved file, and a later start removes it once they exited.
func refreshStableCopy(target, source string) error {
	sourceInfo, err := os.Stat(source)
	if err != nil {
		return fmt.Errorf("stat Orchestrator executable: %w", err)
	}
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	removeStableLeftovers(dir)
	if info, err := os.Stat(target); err == nil && info.Size() == sourceInfo.Size() && info.ModTime().Equal(sourceInfo.ModTime()) {
		return nil
	}
	suffix := make([]byte, 6)
	if _, err := rand.Read(suffix); err != nil {
		return err
	}
	tag := hex.EncodeToString(suffix)
	fresh := filepath.Join(dir, ".ao-new-"+tag)
	if err := copyExecutable(source, fresh, sourceInfo.ModTime()); err != nil {
		_ = os.Remove(fresh)
		return fmt.Errorf("copy Orchestrator executable: %w", err)
	}
	// Free (or not yet there): one rename replaces it with no gap in between.
	if err := os.Rename(fresh, target); err == nil {
		return nil
	}
	// Locked by a running ao: move it out of the way, then put the new one in.
	aside := filepath.Join(dir, ".ao-old-"+tag)
	if err := os.Rename(target, aside); err != nil {
		_ = os.Remove(fresh)
		return fmt.Errorf("move the running ao aside: %w", err)
	}
	if err := os.Rename(fresh, target); err != nil {
		_ = os.Rename(aside, target)
		_ = os.Remove(fresh)
		return fmt.Errorf("install the new ao: %w", err)
	}
	return nil
}

// removeStableLeftovers deletes copies moved aside by earlier refreshes and
// half-written new ones. One a running ao still uses cannot be removed and is
// tried again at the next start.
func removeStableLeftovers(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".ao-old-") || strings.HasPrefix(name, ".ao-new-") {
			_ = os.Remove(filepath.Join(dir, name))
		}
	}
}

// useStableCopy points Executable at the refreshed copy for a daemon whose own
// exe is a staged build. It reports false, leaving Executable on this process's
// own path, when the exe is not a staged build or the copy cannot be made.
func useStableCopy(dataDir, exe string) (bool, error) {
	if !inStagedAppBin(exe) {
		return false, nil
	}
	target := stableCopyPath(dataDir, exe)
	if err := refreshStableCopy(target, exe); err != nil {
		return false, err
	}
	stableExecutable.Store(&target)
	return true, nil
}
