package disk

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeFile(t *testing.T, path string, size int) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(strings.Repeat("a", size)), 0o600); err != nil {
		t.Fatal(err)
	}
}

func walkTree(t *testing.T, root string) treeUsage {
	t.Helper()
	usage, err := newWalker().walk(context.Background(), root, walkOptions{worktree: true})
	if err != nil {
		t.Fatal(err)
	}
	return usage
}

// A junction (Windows) or symlink pointing out of a worktree is not followed:
// what it points at is neither counted nor, later, ever at risk.
func TestWalkDoesNotFollowLinks(t *testing.T) {
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "big.bin"), 100_000)
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "own.txt"), 10)
	linkDir(t, outside, filepath.Join(root, "node_modules", "linked"))
	linkDir(t, outside, filepath.Join(root, "linked"))

	if usage := walkTree(t, root); usage.bytes != 10 || usage.unreadable != 0 {
		t.Fatalf("bytes = %d, unreadable = %d, want 10 and 0", usage.bytes, usage.unreadable)
	}
	// The walked root itself may be a link too.
	if usage := walkTree(t, filepath.Join(root, "linked")); usage.bytes != 0 {
		t.Fatalf("link root counted %d bytes", usage.bytes)
	}
}

func TestWalkReadsPathsOver260Characters(t *testing.T) {
	root := t.TempDir()
	deep := root
	for len(deep) < 400 {
		deep = filepath.Join(deep, strings.Repeat("d", 40))
	}
	writeFile(t, filepath.Join(deep, "deep.txt"), 1234)

	if usage := walkTree(t, root); usage.bytes != 1234 || usage.unreadable != 0 {
		t.Fatalf("bytes = %d, unreadable = %d, want 1234 and 0", usage.bytes, usage.unreadable)
	}
}

func TestWalkMarksLockedFileUnknown(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "free.txt"), 10)
	locked := filepath.Join(root, "locked.txt")
	writeFile(t, locked, 20)
	lockFile(t, locked)

	usage := walkTree(t, root)
	if usage.unreadable != 1 {
		t.Fatalf("unreadable = %d, want 1", usage.unreadable)
	}
	if usage.bytes < 10 {
		t.Fatalf("bytes = %d, the readable files must still be counted", usage.bytes)
	}
}

func TestWalkCountsHardlinksOnce(t *testing.T) {
	root := t.TempDir()
	first := filepath.Join(root, "a", "data.bin")
	writeFile(t, first, 70_000)
	if err := os.MkdirAll(filepath.Join(root, "b"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(first, filepath.Join(root, "b", "same.bin")); err != nil {
		t.Skipf("hardlinks are not supported here: %v", err)
	}

	walk := newWalker()
	all, err := walk.walk(context.Background(), root, walkOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if all.bytes != 70_000 {
		t.Fatalf("bytes = %d, want the shared data once", all.bytes)
	}
	// And once across a report: a later tree holding the same data adds nothing.
	again, err := walk.walk(context.Background(), filepath.Join(root, "b"), walkOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if again.bytes != 0 {
		t.Fatalf("second tree = %d bytes, want 0", again.bytes)
	}
}

func TestWalkStopsWhenCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := newWalker().walk(ctx, t.TempDir(), walkOptions{}); err == nil {
		t.Fatal("a cancelled walk must say so")
	}
}

func TestProcessUsesWholePathComponentsOnly(t *testing.T) {
	root := pathKey(filepath.Join(t.TempDir(), "proj-3"))
	sibling := root + "4"
	for _, tc := range []struct {
		name    string
		process runningProcess
		want    bool
	}{
		{name: "cwd inside", process: runningProcess{cwd: filepath.FromSlash(root + "/frontend")}, want: true},
		{name: "program inside", process: runningProcess{exe: filepath.FromSlash(root + "/bin/app.exe")}, want: true},
		{name: "named in command", process: runningProcess{commandLine: `node "` + filepath.FromSlash(root) + `" --x`}, want: true},
		{name: "sibling cwd", process: runningProcess{cwd: filepath.FromSlash(sibling)}},
		{name: "sibling in command", process: runningProcess{commandLine: "git -C " + filepath.FromSlash(sibling) + " status"}},
		{name: "elsewhere", process: runningProcess{cwd: os.TempDir()}},
	} {
		if got := tc.process.uses(root); got != tc.want {
			t.Errorf("%s: uses = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// A worktree that is itself a link was not looked at.
func TestWalkCountsAWorktreeReachedThroughALinkAsUnread(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "real", ".env"), 3)
	link := filepath.Join(root, "link")
	linkDir(t, filepath.Join(root, "real"), link)

	usage, err := newWalker().walk(context.Background(), link, walkOptions{worktree: true})
	if err != nil || usage.unreadable != 1 {
		t.Fatalf("usage = %+v, %v", usage, err)
	}
}

// Opening is what tells a locked file from a readable one, whatever git says.
func TestUnreadableFilesCountsWhatCannotBeOpened(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "ok", "a.txt"), 3)
	writeFile(t, filepath.Join(root, "sub", "deep", "b.sh"), 3)
	lockFile(t, filepath.Join(root, "sub", "deep", "b.sh"))

	n, err := newWalker().unreadableFiles(context.Background(), root)
	if err != nil || n != 1 {
		t.Fatalf("unreadable = %d, %v", n, err)
	}
}
