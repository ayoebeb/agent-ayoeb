//go:build windows

package disk

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A file locked or merely held open keeps the whole worktree, with every file in
// it: nothing is deleted half way.
func TestCleanupKeepsAWorktreeWithAnOpenFileWhole(t *testing.T) {
	cases := map[string]struct {
		file string
		open func(t *testing.T, path string)
	}{
		"locked source file":  {filepath.Join("bin", "tool.sh"), lockFile},
		"locked build output": {filepath.Join("node_modules", "dep", "index.js"), lockFile},
		// Readable by others, so it passes the report's read check, yet the
		// directory cannot be moved while it is open.
		"build output held open": {filepath.Join("node_modules", "dep", "index.js"), func(t *testing.T, path string) {
			file, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = file.Close() })
		}},
	}
	for name, test := range cases {
		t.Run(name, func(t *testing.T) {
			f := newCleanFixture(t)
			path := f.ended(t, "proj-1")
			writeFile(t, filepath.Join(path, "node_modules", "dep", "index.js"), 50)
			writeFile(t, filepath.Join(path, "node_modules", "a-first.js"), 50)
			plan := f.plan(t)
			if !planned(plan, path) {
				t.Fatalf("not planned: %+v", plan.Kept)
			}
			test.open(t, filepath.Join(path, test.file))
			got := outcomeFor(t, f.apply(t, plan), CleanWorktree)
			if got.Removed || got.Skipped == "" {
				t.Fatalf("outcome: %+v", got)
			}
			assertExists(t, filepath.Join(path, "node_modules", "a-first.js"))
			assertExists(t, filepath.Join(path, ".git"))
			assertExists(t, filepath.Join(path, ".gitignore"))
			// Still a worktree git knows.
			gitRun(t, path, "status", "--porcelain")
		})
	}
}

func TestGoCacheTrimLeavesALockedEntry(t *testing.T) {
	f := newCleanFixture(t)
	_, paths := cacheOf(t, f, 4)
	f.limitGB = 1
	plan := f.plan(t)
	lockFile(t, paths[0])
	got := outcomeFor(t, f.apply(t, plan), CleanGoCache)
	if !got.Removed || !strings.Contains(got.Skipped, "could not be removed") {
		t.Fatalf("outcome: %+v", got)
	}
	assertExists(t, paths[0])
	assertGone(t, paths[1])
}
