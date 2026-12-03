//go:build windows

package disk

import (
	"strings"
	"testing"
)

// A locked entry stays, the log never calls it removed, and the rest go.
func TestTrimLeavesALockedEntry(t *testing.T) {
	f := newTrim(t, "", 4)
	f.limitGB = 1
	plan := f.plan(t)
	lockFile(t, f.paths[0])
	got := f.apply(t, plan)
	if !got.Removed || got.Count != 3 || !strings.Contains(got.Skipped, "could not be removed") {
		t.Fatalf("outcome: %+v", got)
	}
	assertExists(t, f.paths[0])
	assertGone(t, f.paths[1])
	for _, entry := range f.log(t) {
		if samePath(entry.Path, f.paths[0]) && entry.Event == logRemoved {
			t.Fatalf("log: %+v", entry)
		}
	}
}
