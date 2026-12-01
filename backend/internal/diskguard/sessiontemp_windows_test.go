//go:build windows

package diskguard

import (
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// holdExclusively opens path the way a program does that allows nobody else to
// open the file at all (share mode 0), until the test ends.
func holdExclusively(t *testing.T, path string) {
	t.Helper()
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := syscall.CreateFile(name, syscall.GENERIC_READ, 0, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = syscall.CloseHandle(handle) })
}

// A file another program holds locked cannot be read, so the folder cannot be
// called safe: it stays whole.
func TestSessionTempKeepsAFolderWithALockedFile(t *testing.T) {
	f := newFixture(t).removalOn()
	dir := f.ensure(t, "proj-1")
	locked := filepath.Join(dir, "sub", "locked.log")
	writeFile(t, locked, 3)
	other := filepath.Join(dir, "other.txt")
	writeFile(t, other, 3)
	holdExclusively(t, locked)

	err := f.discard("proj-1")
	if err == nil || !strings.Contains(err.Error(), "could not be opened") {
		t.Fatalf("err = %v, want a kept folder with a locked file", err)
	}
	assertThere(t, locked, other)
	if len(f.removed) != 0 {
		t.Fatalf("removed %v", f.removed)
	}
}

// The same on a long path (over MAX_PATH): the lock is still found.
func TestSessionTempKeepsAFolderWithALockedFileOnALongPath(t *testing.T) {
	f := newFixture(t).removalOn()
	dir := f.ensure(t, "proj-1")
	locked := filepath.Join(deepPath(dir), "locked.log")
	writeFile(t, locked, 3)
	holdExclusively(t, `\\?\`+locked)

	if err := f.discard("proj-1"); err == nil {
		t.Fatal("removed a folder holding a locked file on a long path")
	}
	assertThere(t, `\\?\`+locked)
}
