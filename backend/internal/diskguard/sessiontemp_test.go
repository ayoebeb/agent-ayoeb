package diskguard

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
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

func newTemp(t *testing.T) (*SessionTempDir, string, *bytes.Buffer) {
	t.Helper()
	dataDir := t.TempDir()
	log := &bytes.Buffer{}
	temp := NewSessionTempDir(dataDir, gitworktree.RemoveAll, slog.New(slog.NewTextHandler(log, nil)))
	temp.renameBackoff = 0
	return temp, dataDir, log
}

func ensure(t *testing.T, temp *SessionTempDir, id string) string {
	t.Helper()
	dir, err := temp.Ensure(id)
	if err != nil {
		t.Fatalf("ensure: %v", err)
	}
	return dir
}

func assertMissing(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s still there (err = %v)", path, err)
	}
}

func TestSessionTempIsCreatedAndRemoved(t *testing.T) {
	temp, dataDir, log := newTemp(t)
	dir := ensure(t, temp, "proj-1")
	if want := filepath.Join(dataDir, "temp", "proj-1"); dir != want {
		t.Fatalf("dir = %q, want %q", dir, want)
	}
	other := ensure(t, temp, "proj-2")
	writeFile(t, filepath.Join(dir, "claude", "scratch.txt"), 10)

	if err := temp.Discard("proj-1"); err != nil {
		t.Fatal(err)
	}
	temp.Wait()
	assertMissing(t, dir)
	if _, err := os.Stat(other); err != nil {
		t.Fatalf("neighbour session: %v", err)
	}
	if !strings.Contains(log.String(), "removed folder") {
		t.Fatalf("removal not logged: %s", log)
	}
	if err := temp.Discard("proj-1"); err != nil {
		t.Fatalf("second discard: %v", err)
	}
}

func TestSessionTempRefusesUnusableIDs(t *testing.T) {
	temp, _, _ := newTemp(t)
	for _, id := range []string{"", ".", "..", ".discarded", "a/b", `a\b`, "c:"} {
		if _, err := temp.Ensure(id); err == nil {
			t.Errorf("Ensure(%q) succeeded", id)
		}
		if err := temp.Discard(id); err == nil {
			t.Errorf("Discard(%q) succeeded", id)
		}
	}
}

func TestSessionTempDoesNotFollowLinksInside(t *testing.T) {
	temp, _, _ := newTemp(t)
	outside := t.TempDir()
	keep := filepath.Join(outside, "keep.txt")
	writeFile(t, keep, 5)
	dir := ensure(t, temp, "proj-1")
	linkDir(t, outside, filepath.Join(dir, "junction"))

	if err := temp.Discard("proj-1"); err != nil {
		t.Fatal(err)
	}
	temp.Wait()
	assertMissing(t, dir)
	if _, err := os.Stat(keep); err != nil {
		t.Fatalf("the junction was followed: %v", err)
	}
}

func TestSessionTempLeavesALinkedSessionFolderAlone(t *testing.T) {
	temp, dataDir, _ := newTemp(t)
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "keep.txt"), 5)
	if err := os.MkdirAll(filepath.Join(dataDir, "temp"), 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dataDir, "temp", "proj-1")
	linkDir(t, outside, link)

	if _, err := temp.Ensure("proj-1"); err == nil {
		t.Fatal("Ensure handed out a linked folder")
	}
	if err := temp.Discard("proj-1"); err == nil {
		t.Fatal("Discard accepted a linked folder")
	}
	temp.Wait()
	if _, err := os.Stat(filepath.Join(outside, "keep.txt")); err != nil {
		t.Fatalf("the link was followed: %v", err)
	}
}

// A worker may leave a lab worktree or clone in its temp folder; whatever work
// is in it must survive the session.
func TestSessionTempKeepsAFolderThatHoldsACheckout(t *testing.T) {
	for name, gitEntry := range map[string]string{
		"linked worktree": filepath.Join("ao-lab", ".git"),
		"clone":           filepath.Join("claude", "scratch", "clone", ".git", "HEAD"),
	} {
		t.Run(name, func(t *testing.T) {
			temp, _, _ := newTemp(t)
			dir := ensure(t, temp, "proj-1")
			writeFile(t, filepath.Join(dir, gitEntry), 5)
			work := filepath.Join(dir, "other.txt")
			writeFile(t, work, 5)

			err := temp.Discard("proj-1")
			if err == nil || !strings.Contains(err.Error(), "git checkout") {
				t.Fatalf("err = %v, want a kept checkout", err)
			}
			temp.Wait()
			for _, path := range []string{filepath.Join(dir, gitEntry), work} {
				if _, err := os.Stat(path); err != nil {
					t.Fatalf("%s: %v", path, err)
				}
			}
		})
	}
}

// A checkout reached only through a link is not in the folder: the link goes,
// the checkout stays where it is.
func TestSessionTempIgnoresACheckoutBehindALink(t *testing.T) {
	temp, _, _ := newTemp(t)
	outside := t.TempDir()
	head := filepath.Join(outside, ".git", "HEAD")
	writeFile(t, head, 5)
	dir := ensure(t, temp, "proj-1")
	linkDir(t, outside, filepath.Join(dir, "junction"))

	if err := temp.Discard("proj-1"); err != nil {
		t.Fatal(err)
	}
	temp.Wait()
	assertMissing(t, dir)
	if _, err := os.Stat(head); err != nil {
		t.Fatalf("the link was followed: %v", err)
	}
}

func TestSessionTempRemovesLongPaths(t *testing.T) {
	temp, _, _ := newTemp(t)
	dir := ensure(t, temp, "proj-1")
	deep := dir
	for len(deep) < 400 {
		deep = filepath.Join(deep, strings.Repeat("n", 40))
	}
	writeFile(t, filepath.Join(deep, "leaf.txt"), 1)

	if err := temp.Discard("proj-1"); err != nil {
		t.Fatal(err)
	}
	temp.Wait()
	assertMissing(t, dir)
}

func TestSessionTempInUseIsLeftInPlace(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("only Windows refuses to rename a directory with an open file")
	}
	temp, _, _ := newTemp(t)
	temp.renameAttempts = 2
	dir := ensure(t, temp, "proj-1")
	writeFile(t, filepath.Join(dir, "sub", "open.log"), 3)
	writeFile(t, filepath.Join(dir, "other.txt"), 3)
	held, err := os.Open(filepath.Join(dir, "sub", "open.log"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = held.Close() }()

	err = temp.Discard("proj-1")
	if err == nil || !strings.Contains(err.Error(), "in use") {
		t.Fatalf("err = %v, want in use", err)
	}
	// Nothing at all was removed.
	for _, name := range []string{filepath.Join("sub", "open.log"), "other.txt"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	if err := held.Close(); err != nil {
		t.Fatal(err)
	}
	if err := temp.Discard("proj-1"); err != nil {
		t.Fatal(err)
	}
	temp.Wait()
	assertMissing(t, dir)
}

func TestSessionTempSweepsLeftoversFromAPreviousRun(t *testing.T) {
	dataDir := t.TempDir()
	left := filepath.Join(dataDir, "temp", discardedName, "proj-1-1")
	writeFile(t, filepath.Join(left, "f"), 1)
	temp := NewSessionTempDir(dataDir, func(ctx context.Context, path string) error {
		return gitworktree.RemoveAll(ctx, path)
	}, nil)
	temp.Wait()
	assertMissing(t, left)
}
