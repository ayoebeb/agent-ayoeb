package disk

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A data directory override says nothing about who owns a Go cache next to it:
// only the configured cache is ever trimmed, and without one nothing is.
func TestTrimTouchesOnlyTheConfiguredCache(t *testing.T) {
	// Another application's cache, exactly where a path derived from the data
	// directory would point.
	other := newTrim(t, "", 8)
	configured := newTrim(t, "", 8)
	for _, test := range []struct {
		name, dir string
		items     int
	}{
		{"nothing configured", "", 0},
		{"another cache configured", configured.dir, 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newTrim(t, other.data, 0)
			f.limitGB = 6
			f.service.deps.GoCacheDir = test.dir
			plan := f.plan(t)
			if len(plan.Items) != test.items {
				t.Fatalf("plan: %+v, kept %+v", plan.Items, plan.Kept)
			}
			if test.items == 0 && (len(plan.Kept) != 1 || !strings.Contains(plan.Kept[0].Reason, "AO_GOCACHE")) {
				t.Fatalf("kept: %+v", plan.Kept)
			}
			f.run(t, plan)
			other.left(t, 0)
			if _, ok := f.service.goCacheLeftover(context.Background(), &Report{Caches: []Item{{Path: other.dir, Bytes: 1 << 40}}}); ok {
				t.Fatal("the report judged a cache AO does not own")
			}
		})
	}
	configured.left(t, 4)
}

// Entries used in the last two hours stay, also when the cache then remains over
// its limit.
func TestTrimKeepsEntriesUsedInTheLastTwoHours(t *testing.T) {
	f := newTrim(t, "", 4)
	f.limitGB = 1
	recent := time.Now().Add(-90 * time.Minute)
	for _, path := range f.paths[2:] {
		if err := os.Chtimes(path, recent, recent); err != nil {
			t.Fatal(err)
		}
	}
	plan := f.plan(t)
	if len(plan.Items) != 1 || plan.Items[0].Count != 2 || !strings.Contains(plan.Items[0].Reason, "last 2 hours") {
		t.Fatalf("plan: %+v", plan.Items)
	}
	f.apply(t, plan)
	f.left(t, 2)
	// Only recent entries are left.
	if again := f.plan(t); len(again.Items) != 0 || len(again.Kept) != 1 || !strings.Contains(again.Kept[0].Reason, "last 2 hours") {
		t.Fatalf("plan: %+v, kept %+v", again.Items, again.Kept)
	}
}

// Whatever is swapped in at a shard's name while the trim runs, a removal takes
// only the file that was checked: nothing outside the cache, and nothing in a
// folder inside it that the scan never looked at.
//
// The hooks run on the cleanup's goroutine, where a test may not fail or skip:
// everything is prepared here first, and a hook only renames it into place.
func TestTrimNeverRemovesThroughASwappedShard(t *testing.T) {
	// A replacement is what gets renamed to the shard's name (staged), and where
	// the file that passes for the planned one is found afterwards (victim).
	type replacement struct{ staged, victim string }
	replacements := map[string]func(t *testing.T, f *trim, shard, name string) replacement{
		"a junction out of the cache": func(t *testing.T, f *trim, shard, name string) replacement {
			outside := t.TempDir()
			victim := f.lookalike(t, filepath.Join(outside, name))
			staged := filepath.Join(f.dir, "staged")
			linkDir(t, outside, staged)
			t.Cleanup(func() { _ = os.Remove(shard) })
			return replacement{staged, victim}
		},
		"a relative link to an unscanned folder in the cache": func(t *testing.T, f *trim, shard, name string) replacement {
			victim := f.lookalike(t, filepath.Join(f.dir, "backup", name))
			// Made beside the shard, so its target means the same once renamed.
			// Making it is also the check whether this host allows symlinks.
			staged := filepath.Join(f.dir, "staged")
			if err := os.Symlink("backup", staged); err != nil {
				t.Skipf("no symlinks here: %v", err)
			}
			t.Cleanup(func() {
				_ = os.Remove(staged)
				_ = os.Remove(shard)
			})
			return replacement{staged, victim}
		},
		"an unscanned folder moved into its place": func(t *testing.T, f *trim, shard, name string) replacement {
			f.lookalike(t, filepath.Join(f.dir, "backup", name))
			return replacement{filepath.Join(f.dir, "backup"), filepath.Join(shard, name)}
		},
	}
	const beforeLook, duringRecord, afterCheck = "before the entry is looked at", "while the record is written", "after the last check"
	for what, prepare := range replacements {
		for _, when := range []string{beforeLook, duringRecord, afterCheck} {
			t.Run(what+", "+when, func(t *testing.T) {
				f := newTrim(t, "", 8)
				f.limitGB = 6
				plan := f.plan(t)
				target := f.paths[0]
				shard, name := filepath.Dir(target), filepath.Base(target)
				moved := filepath.Join(shard+".moved", name)
				with := prepare(t, f, shard, name)
				var swapped bool
				var swapErr error
				swap := func() {
					if swapped {
						return
					}
					swapped = true
					if swapErr = os.Rename(shard, shard+".moved"); swapErr == nil {
						swapErr = os.Rename(with.staged, shard)
					}
				}
				switch when {
				case beforeLook:
					// The process check comes after the scan and before the entry.
					f.service.deps.listProcesses = func(context.Context) ([]runningProcess, error) {
						swap()
						return nil, nil
					}
				case duringRecord:
					f.wrapLog(&testLog{onWrite: func(entry cleanLogEntry) {
						if entry.Event == logRemoving && samePath(entry.Path, target) {
							swap()
						}
					}})
				case afterCheck:
					f.service.deps.beforeUnlink = func(path string) {
						if samePath(path, target) {
							swap()
						}
					}
				}
				state := f.run(t, plan)
				if !swapped || swapErr != nil || state.Error != "" || state.Result == nil {
					t.Fatalf("swapped %v (%v): %+v", swapped, swapErr, state)
				}
				assertExists(t, with.victim)
				entries := f.log(t)
				switch when {
				case beforeLook:
					assertExists(t, moved)
					for _, entry := range entries {
						if samePath(entry.Path, target) {
							t.Fatalf("announced a removal in a folder that was swapped: %+v", entry)
						}
					}
				case duringRecord:
					assertExists(t, moved)
					if len(entries) < 2 || entries[1].Event != logNotRemoved || entries[1].Reason == "" {
						t.Fatalf("log: %+v", entries)
					}
				case afterCheck:
					// The removal is bound to the folder that was checked, wherever it
					// went: the planned file goes, and only that one.
					assertGone(t, moved)
					if len(entries) < 2 || entries[1].Event != logRemoved {
						t.Fatalf("log: %+v", entries)
					}
				}
			})
		}
	}
}

// lookalike writes a file that passes for the first planned entry by name, size
// and time.
func (f *trim) lookalike(t *testing.T, path string) string {
	t.Helper()
	info, err := os.Lstat(f.paths[0])
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, path, int(info.Size()))
	if err := os.Chtimes(path, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	return path
}

// Every plan and apply has its own id: its result stays readable after others
// have run, and only that id cancels it.
func TestCleanupOperationsAreAddressedByID(t *testing.T) {
	f := newTrim(t, "", 8)
	f.limitGB = 6
	release := make(chan struct{})
	block := true
	f.service.deps.listProcesses = func(ctx context.Context) ([]runningProcess, error) {
		if block {
			select {
			case <-release:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		return nil, nil
	}

	first, err := f.service.PlanCleanup()
	if err != nil || first.OperationID == "" || !first.Running {
		t.Fatalf("plan: %+v, %v", first, err)
	}
	if _, err := f.service.PlanCleanup(); !errors.Is(err, ErrCleanBusy) {
		t.Fatalf("a second plan while one runs: %v", err)
	}
	if _, err := f.service.CancelCleanup("someone-else"); !errors.Is(err, ErrOperationNotFound) {
		t.Fatalf("cancel of an unknown operation: %v", err)
	}
	if state, err := f.service.CleanOperation(first.OperationID); err != nil || !state.Running {
		t.Fatalf("another id cancelled it: %+v, %v", state, err)
	}
	cancelled, err := f.service.CancelCleanup(first.OperationID)
	if err != nil || cancelled.Running || cancelled.OperationID != first.OperationID || cancelled.Plan != nil {
		t.Fatalf("cancel: %+v, %v", cancelled, err)
	}

	block = false
	plan := f.plan(t)
	planned := f.service.CleanState().OperationID
	applied, err := f.service.ApplyCleanup(plan.ID)
	if err != nil || applied.OperationID == "" || applied.OperationID == planned {
		t.Fatalf("apply: %+v, %v", applied, err)
	}
	f.service.WaitCleanup()
	// Another client plans afterwards.
	later := f.plan(t)

	result, err := f.service.CleanOperation(applied.OperationID)
	if err != nil || result.Result == nil || result.Result.PlanID != plan.ID {
		t.Fatalf("the apply's own result: %+v, %v", result, err)
	}
	// Cancelling a finished operation leaves the running or latest one alone.
	if _, err := f.service.CancelCleanup(applied.OperationID); err != nil {
		t.Fatal(err)
	}
	if now := f.service.CleanState(); now.Plan == nil || now.Plan.ID != later.ID {
		t.Fatalf("latest: %+v", now)
	}
	if _, err := f.service.CleanOperation(""); !errors.Is(err, ErrOperationNotFound) {
		t.Fatalf("an empty id: %v", err)
	}
	for range keptOperations + 1 {
		f.plan(t)
	}
	if _, err := f.service.CleanOperation(applied.OperationID); !errors.Is(err, ErrOperationNotFound) {
		t.Fatalf("an operation past the kept ones: %v", err)
	}
}
