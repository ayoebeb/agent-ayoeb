package agentlaunch

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func exeName() string {
	if runtime.GOOS == "windows" {
		return "ao.exe"
	}
	return "ao"
}

// stagedBuild writes <root>/app-bin/<build>/daemon/ao(.exe) the way the desktop
// app stages one, and returns its path.
func stagedBuild(t *testing.T, root, build, content string, modTime time.Time) string {
	t.Helper()
	exe := filepath.Join(root, "app-bin", build, "daemon", exeName())
	if err := os.MkdirAll(filepath.Dir(exe), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exe, []byte(content), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(exe, modTime, modTime); err != nil {
		t.Fatal(err)
	}
	return exe
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// TestStableCopyServesTheCurrentAoAfterAnUpdate is the bug: a chat started
// before an update pinned the folder that Executable gave it then. That folder
// must now hold the new program, and no staged build folder may be involved.
func TestStableCopyServesTheCurrentAoAfterAnUpdate(t *testing.T) {
	t.Cleanup(func() { stableExecutable.Store(nil) })
	home := t.TempDir()
	dataDir := home
	base := time.Now().Add(-time.Hour)

	oldBuild := stagedBuild(t, home, "0.16.0-1-1", "old program", base)
	if ok, err := useStableCopy(dataDir, oldBuild); err != nil || !ok {
		t.Fatalf("useStableCopy(old) = %v, %v", ok, err)
	}
	// A live chat pins this folder now, when it starts.
	chatPins := PinnedDir(Executable, dataDir)
	if want := filepath.Join(dataDir, "runtime", stableCopyDirName); chatPins != want {
		t.Fatalf("a chat pins %q, want the stable folder %q", chatPins, want)
	}
	if strings.Contains(chatPins, "app-bin") {
		t.Fatalf("a chat pins a staged build folder: %q", chatPins)
	}
	if got := readFile(t, filepath.Join(chatPins, exeName())); got != "old program" {
		t.Fatalf("stable ao = %q before the update", got)
	}

	// The update: a new build is staged and its daemon starts.
	newBuild := stagedBuild(t, home, "0.16.3-2-2", "new program, longer", base.Add(time.Minute))
	if ok, err := useStableCopy(dataDir, newBuild); err != nil || !ok {
		t.Fatalf("useStableCopy(new) = %v, %v", ok, err)
	}
	if got := PinnedDir(Executable, dataDir); got != chatPins {
		t.Fatalf("the folder moved from %q to %q: a running chat would keep the old one", chatPins, got)
	}
	if got := readFile(t, filepath.Join(chatPins, exeName())); got != "new program, longer" {
		t.Fatalf("after the update the chat's ao = %q, want the new program", got)
	}
	// Hooks call Executable, which is the stable copy: the right program too.
	hookExe, err := Executable()
	if err != nil || hookExe != filepath.Join(chatPins, exeName()) {
		t.Fatalf("Executable() = %q, %v; want the stable copy", hookExe, err)
	}
	// The old staged build is untouched, so a process still running from it is fine.
	if got := readFile(t, oldBuild); got != "old program" {
		t.Fatalf("the old staged build changed: %q", got)
	}
	entries, err := os.ReadDir(chatPins)
	if err != nil || len(entries) != 1 {
		t.Fatalf("stable folder holds %v (%v), want only ao", entries, err)
	}
}

// TestStableCopyIsPerDataDir: a dev or second daemon with its own data dir fills
// its own folder with its own program, and a daemon that is not a staged build
// of the installed app gets no copy at all.
func TestStableCopyIsPerDataDir(t *testing.T) {
	t.Cleanup(func() { stableExecutable.Store(nil) })
	installedHome := t.TempDir()
	devData := t.TempDir()
	base := time.Now().Add(-time.Hour)

	installed := stagedBuild(t, installedHome, "0.16.3-2-2", "installed app", base)
	if _, err := useStableCopy(installedHome, installed); err != nil {
		t.Fatal(err)
	}

	// A dev daemon runs from a build output folder, not from app-bin.
	devExe := filepath.Join(t.TempDir(), "bin", exeName())
	if err := os.MkdirAll(filepath.Dir(devExe), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(devExe, []byte("dev build"), 0o700); err != nil {
		t.Fatal(err)
	}
	stableExecutable.Store(nil)
	if ok, err := useStableCopy(devData, devExe); err != nil || ok {
		t.Fatalf("useStableCopy(dev) = %v, %v; want no copy", ok, err)
	}
	if _, err := os.Stat(filepath.Join(devData, "runtime", stableCopyDirName)); !os.IsNotExist(err) {
		t.Fatalf("a dev data dir got a stable folder (stat err %v)", err)
	}
	if got, err := Executable(); err != nil || got == filepath.Join(installedHome, "runtime", stableCopyDirName, exeName()) {
		t.Fatalf("a dev daemon was given the installed app's ao: %q, %v", got, err)
	}

	// A second app-bin daemon with its own data dir keeps its own program.
	otherHome := t.TempDir()
	other := stagedBuild(t, otherHome, "9.9.9-3-3", "other app", base)
	if _, err := useStableCopy(devData, other); err != nil {
		t.Fatal(err)
	}
	if got := readFile(t, filepath.Join(devData, "runtime", stableCopyDirName, exeName())); got != "other app" {
		t.Fatalf("second data dir ao = %q", got)
	}
	if got := readFile(t, filepath.Join(installedHome, "runtime", stableCopyDirName, exeName())); got != "installed app" {
		t.Fatalf("installed data dir ao = %q, changed by another data dir", got)
	}
}

func TestStableCopyLeavesAnUpToDateCopyAloneAndClearsLeftovers(t *testing.T) {
	t.Cleanup(func() { stableExecutable.Store(nil) })
	home := t.TempDir()
	exe := stagedBuild(t, home, "0.16.3-2-2", "program", time.Now().Add(-time.Hour))
	target := stableCopyPath(home, exe)
	if err := refreshStableCopy(target, exe); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(target)
	for _, name := range []string{".ao-old-aaaa", ".ao-new-bbbb"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := refreshStableCopy(target, exe); err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(target)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("an up-to-date copy was rewritten (%v)", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("stable folder holds %v (%v), want only ao", entries, err)
	}
}

func TestInStagedAppBin(t *testing.T) {
	sep := string(filepath.Separator)
	for path, want := range map[string]bool{
		filepath.Join("h", "app-bin", "b", "daemon", "ao.exe"):      true,
		filepath.Join("h", "APP-BIN", "b", "Daemon", "ao.exe"):      true,
		filepath.Join("h", "bin", "ao.exe"):                         false,
		filepath.Join("h", "app-bin", "b", "ao.exe"):                false,
		filepath.Join("h", "frontend", "daemon", "ao.exe"):          false,
		sep + filepath.Join("x", "runtime", "ao-current", "ao.exe"): false,
	} {
		if got := inStagedAppBin(path); got != want {
			t.Errorf("inStagedAppBin(%q) = %v, want %v", path, got, want)
		}
	}
}
