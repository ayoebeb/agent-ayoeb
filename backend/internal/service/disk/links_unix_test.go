//go:build !windows

package disk

import (
	"os"
	"path/filepath"
	"testing"
)

func linkDir(t *testing.T, target, link string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(link), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

// lockFile takes away read access, the nearest thing to a Windows lock.
func lockFile(t *testing.T, path string) {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("root can read anything")
	}
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
}
