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

// A shard swapped for a link while the trim runs must not lead a removal out of
// the cache: neither while the record is flushed, nor after the last check.
func TestTrimNeverRemovesThroughASwappedShard(t *testing.T) {
	for _, when := range []string{"while the record is written", "after the last check"} {
		t.Run(when, func(t *testing.T) {
			f := newTrim(t, "", 8)
			f.limitGB = 6
			plan := f.plan(t)
			target := f.paths[0]
			shard := filepath.Dir(target)
			outside := t.TempDir()
			// The same name outside, which an absolute path would now reach.
			victim := filepath.Join(outside, filepath.Base(target))
			writeFile(t, victim, 100)
			swapped := false
			swap := func(path string) {
				if swapped || !samePath(path, target) {
					return
				}
				swapped = true
				if err := os.Rename(shard, shard+".moved"); err != nil {
					t.Fatal(err)
				}
				linkDir(t, outside, shard)
			}
			if when == "after the last check" {
				f.service.deps.beforeUnlink = swap
			} else {
				f.wrapLog(&testLog{onWrite: func(entry cleanLogEntry) {
					if entry.Event == logRemoving {
						swap(entry.Path)
					}
				}})
			}
			state := f.run(t, plan)
			if !swapped || state.Error != "" || state.Result == nil {
				t.Fatalf("swapped %v: %+v", swapped, state)
			}
			assertExists(t, victim)
			assertExists(t, filepath.Join(shard+".moved", filepath.Base(target)))
			entries := f.log(t)
			if len(entries) < 2 || entries[1].Event != logNotRemoved || entries[1].Reason == "" {
				t.Fatalf("log: %+v", entries)
			}
		})
	}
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
