package diskguard

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// linkDir makes link point at the target directory: a junction on Windows,
// which needs no privilege, and a symlink elsewhere.
func linkDir(t *testing.T, target, link string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		if out, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
			t.Fatalf("mklink: %v: %s", err, out)
		}
		return
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func writeFile(t *testing.T, path string, size int) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, make([]byte, size), 0o600); err != nil {
		t.Fatal(err)
	}
}

func assertThere(t *testing.T, paths ...string) {
	t.Helper()
	for _, path := range paths {
		if _, err := os.Lstat(path); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
	}
}

// Ensure only creates: it makes the session's folder, marks it as AO's, and
// hands the same folder out again.
func TestSessionTempIsCreatedAndMarked(t *testing.T) {
	dataDir := t.TempDir()
	temp := NewSessionTempDir(dataDir)
	dir, err := temp.Ensure("proj-1")
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(dataDir, "temp", "proj-1"); dir != want {
		t.Fatalf("dir = %q, want %q", dir, want)
	}
	if !OwnedBy(dir, "proj-1") || OwnedBy(dir, "proj-2") {
		t.Fatal("the folder is not marked for its own session only")
	}
	writeFile(t, filepath.Join(dir, "work.txt"), 1)
	again, err := temp.Ensure("proj-1")
	if err != nil || again != dir {
		t.Fatalf("second Ensure = %q, %v", again, err)
	}
	assertThere(t, filepath.Join(dir, "work.txt"))
}

func TestSessionTempRefusesUnusableIDs(t *testing.T) {
	temp := NewSessionTempDir(t.TempDir())
	for _, id := range []string{"", ".", "..", ".discarded", "a/b", `a\b`, "c:"} {
		if _, err := temp.Ensure(id); err == nil {
			t.Errorf("Ensure(%q) succeeded", id)
		}
	}
}

// A folder AO did not make is never handed out as the session's temp folder.
func TestSessionTempDoesNotAdoptAForeignFolder(t *testing.T) {
	dataDir := t.TempDir()
	temp := NewSessionTempDir(dataDir)
	theirs := filepath.Join(dataDir, "temp", "proj-1")
	writeFile(t, filepath.Join(theirs, "mine.txt"), 1)
	if _, err := temp.Ensure("proj-1"); err == nil || !strings.Contains(err.Error(), "did not create") {
		t.Fatalf("err = %v, want a refusal", err)
	}
	// Another session's marker does not count either.
	dir, err := temp.Ensure("proj-2")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, SessionTempMarker), []byte("proj-9\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := temp.Ensure("proj-2"); err == nil {
		t.Fatal("Ensure handed out a folder marked for another session")
	}
	assertThere(t, filepath.Join(theirs, "mine.txt"))
}

func TestSessionTempLeavesALinkedSessionFolderAlone(t *testing.T) {
	dataDir := t.TempDir()
	temp := NewSessionTempDir(dataDir)
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "keep.txt"), 5)
	if err := os.MkdirAll(filepath.Join(dataDir, "temp"), 0o700); err != nil {
		t.Fatal(err)
	}
	linkDir(t, outside, filepath.Join(dataDir, "temp", "proj-1"))

	if _, err := temp.Ensure("proj-1"); err == nil {
		t.Fatal("Ensure handed out a linked folder")
	}
	assertThere(t, filepath.Join(outside, "keep.txt"))
	if _, err := os.Stat(filepath.Join(outside, SessionTempMarker)); err == nil {
		t.Fatal("a marker was written through the link")
	}
}

func TestSessionTempRefusesALinkedRoot(t *testing.T) {
	dataDir := t.TempDir()
	outside := t.TempDir()
	linkDir(t, outside, filepath.Join(dataDir, "temp"))
	if _, err := NewSessionTempDir(dataDir).Ensure("proj-1"); err == nil {
		t.Fatal("Ensure used a linked temp root")
	}
	entries, _ := os.ReadDir(outside)
	if len(entries) != 0 {
		t.Fatalf("wrote through the linked root: %v", entries)
	}
}
