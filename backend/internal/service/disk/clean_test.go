package disk

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// trim is a cleanup service on a Go build cache under a temp AO home. A "GB" of
// the limit is 100 bytes.
type trim struct {
	service   *Service
	data, dir string
	// paths are the cache's trimmable entries, oldest first, 100 bytes each.
	paths     []string
	limitGB   int
	now       time.Time
	processes []runningProcess
	// processErr fails the process list.
	processErr error
}

// newTrim builds a cache of the given number of entries. With the README,
// trim.txt and one 100-byte executable, eight entries are 975 bytes.
func newTrim(t *testing.T, data string, entries int) *trim {
	t.Helper()
	if data == "" {
		data = filepath.Join(t.TempDir(), "ao", "data")
	}
	f := &trim{data: data, dir: filepath.Join(filepath.Dir(data), "tools", "gocache"), now: time.Now()}
	for _, dir := range []string{f.data, f.dir} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(f.dir, "README"), []byte(goCacheReadme+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(f.dir, "trim.txt"), 5)
	// A cached `go run` executable: Go's own, never trimmed.
	writeFile(t, f.executable(), 100)
	old := time.Now().Add(-100 * time.Hour)
	for i := range entries {
		shard := []string{"00", "7f", "ff"}[i%3]
		suffix := []string{"-a", "-d"}[i%2]
		path := filepath.Join(f.dir, shard, shard+strings.Repeat("0", 60)+fmt.Sprintf("%02d", i)+suffix)
		writeFile(t, path, 100)
		at := old.Add(time.Duration(i) * time.Hour)
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
		f.paths = append(f.paths, path)
	}
	f.service = New(context.Background(), Deps{
		Store: &fakeStore{}, DataDir: f.data, GoCacheDir: f.dir,
		Now:            func() time.Time { return f.now },
		GoCacheLimitGB: func(context.Context) (int, error) { return f.limitGB, nil },
		listProcesses: func(context.Context) ([]runningProcess, error) {
			return f.processes, f.processErr
		},
		gigabyte: 100,
	})
	return f
}

func (f *trim) executable() string {
	return filepath.Join(f.dir, "cd", "cd"+strings.Repeat("0", 62)+"-d", "tool.exe")
}

func (f *trim) plan(t *testing.T) CleanPlan {
	t.Helper()
	f.service.PlanCleanup()
	f.service.WaitCleanup()
	state := f.service.CleanState()
	if state.Plan == nil {
		t.Fatalf("no plan: %+v", state)
	}
	return *state.Plan
}

// run applies the plan and returns the state it ended in.
func (f *trim) run(t *testing.T, plan CleanPlan) CleanState {
	t.Helper()
	if _, err := f.service.ApplyCleanup(plan.ID); err != nil {
		t.Fatal(err)
	}
	f.service.WaitCleanup()
	return f.service.CleanState()
}

// apply is run for a plan with one item that finishes.
func (f *trim) apply(t *testing.T, plan CleanPlan) CleanOutcome {
	t.Helper()
	state := f.run(t, plan)
	if state.Error != "" || state.Result == nil || len(state.Result.Outcomes) != 1 {
		t.Fatalf("apply: %+v", state)
	}
	return state.Result.Outcomes[0]
}

// left asserts that the entries from index from on are there and the ones before
// it are gone.
func (f *trim) left(t *testing.T, from int) {
	t.Helper()
	for i, path := range f.paths {
		if i < from {
			assertGone(t, path)
		} else {
			assertExists(t, path)
		}
	}
}

func (f *trim) log(t *testing.T) []cleanLogEntry {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(f.data, "disk-cleanup.log"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var entries []cleanLogEntry
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if line == "" {
			continue
		}
		var entry cleanLogEntry
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("log line %q: %v", line, err)
		}
		entries = append(entries, entry)
	}
	return entries
}

func assertGone(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("%s is still there (%v)", path, err)
	}
}

// testLog stands in for the log file: it fails a chosen write or the flush, and
// lets a test act between a record and the removal it announces.
type testLog struct {
	logFile
	writes    int
	failWrite int // 1-based; 0 fails none
	failSync  bool
	onWrite   func(entry cleanLogEntry)
	synced    int
}

func (l *testLog) Write(p []byte) (int, error) {
	l.writes++
	if l.writes == l.failWrite {
		return 0, errors.New("no space left on device")
	}
	if l.onWrite != nil {
		var entry cleanLogEntry
		if err := json.Unmarshal(p, &entry); err != nil {
			return 0, err
		}
		l.onWrite(entry)
	}
	return l.logFile.Write(p)
}

func (l *testLog) Sync() error {
	if l.failSync {
		return errors.New("flush failed")
	}
	l.synced++
	return l.logFile.Sync()
}

func (f *trim) wrapLog(l *testLog) {
	f.service.deps.wrapLog = func(file logFile) logFile {
		l.logFile = file
		return l
	}
}

func TestPlanRemovesNothingAndApplyTrimsTheOldestEntriesToTheLimit(t *testing.T) {
	f := newTrim(t, "", 8)
	f.limitGB = 6
	plan := f.plan(t)
	if len(plan.Items) != 1 || plan.Items[0].Kind != CleanGoCache || plan.Items[0].Count != 4 || plan.FreesBytes != 400 {
		t.Fatalf("plan: %+v kept %+v", plan.Items, plan.Kept)
	}
	// The dry run says what the process check does not cover.
	for _, want := range []string{"every 2 seconds, not continuously", "can fail once and then rebuild"} {
		if !strings.Contains(plan.Items[0].Reason, want) {
			t.Fatalf("reason lacks %q: %s", want, plan.Items[0].Reason)
		}
	}
	f.left(t, 0)
	if len(f.log(t)) != 0 {
		t.Fatal("the plan logged something")
	}
	if _, err := f.service.ApplyCleanup("not-this-plan"); !errors.Is(err, ErrPlanNotFound) {
		t.Fatalf("another id: %v", err)
	}

	if got := f.apply(t, plan); !got.Removed || got.Count != 4 || got.Bytes != 400 || got.Skipped != "" {
		t.Fatalf("outcome: %+v", got)
	}
	f.left(t, 4)
	for _, path := range []string{filepath.Join(f.dir, "README"), filepath.Join(f.dir, "trim.txt"), filepath.Join(f.dir, "00"), f.executable()} {
		assertExists(t, path)
	}
	entries := f.log(t)
	if len(entries) != 8 {
		t.Fatalf("log: %+v", entries)
	}
	for i, entry := range entries {
		want := []string{logRemoving, logRemoved}[i%2]
		if entry.Event != want || !samePath(entry.Path, f.paths[i/2]) || entry.Bytes != 100 || entry.Reason == "" ||
			entry.Time.IsZero() || entry.PlanID != plan.ID {
			t.Fatalf("log entry %d: %+v", i, entry)
		}
	}
	if _, err := f.service.ApplyCleanup(plan.ID); !errors.Is(err, ErrPlanNotFound) {
		t.Fatalf("a plan applied twice: %v", err)
	}
}

func TestPlanExpires(t *testing.T) {
	f := newTrim(t, "", 8)
	f.limitGB = 6
	plan := f.plan(t)
	f.now = f.now.Add(planTTL)
	if _, err := f.service.ApplyCleanup(plan.ID); !errors.Is(err, ErrPlanExpired) {
		t.Fatalf("an old plan: %v", err)
	}
	f.left(t, 0)
}

// "removing" is on disk, flushed, while the file is still there.
func TestEveryRemovalIsRecordedBeforeItHappens(t *testing.T) {
	f := newTrim(t, "", 8)
	f.limitGB = 6
	l := &testLog{}
	records := 0
	// Runs on the cleanup's goroutine: it reports with Errorf, which does not stop
	// that goroutine.
	l.onWrite = func(entry cleanLogEntry) {
		_, err := os.Lstat(entry.Path)
		switch entry.Event {
		case logRemoving:
			if err != nil {
				t.Errorf("%s was not there when its record was written: %v", entry.Path, err)
			}
			if l.synced != records {
				t.Errorf("an earlier record was not flushed: %d of %d", l.synced, records)
			}
			records++
		case logRemoved:
			if l.synced != records {
				t.Errorf("%s was removed before its record was flushed", entry.Path)
			}
			if !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("%s is called removed and is still there (%v)", entry.Path, err)
			}
		}
	}
	f.wrapLog(l)
	f.apply(t, f.plan(t))
	if records != 4 || l.synced != 4 {
		t.Fatalf("%d records, %d flushes", records, l.synced)
	}
}

// The log opens and then fails, as on a disk that fills up: nothing more goes.
func TestApplyStopsWhenTheLogCannotBeAppended(t *testing.T) {
	for name, test := range map[string]struct {
		log *testLog
		// removed is how many entries are gone afterwards.
		removed int
	}{
		"the first record":               {&testLog{failWrite: 1}, 0},
		"the first flush":                {&testLog{failSync: true}, 0},
		"the record after a removal":     {&testLog{failWrite: 2}, 1},
		"the record before the next one": {&testLog{failWrite: 3}, 1},
	} {
		t.Run(name, func(t *testing.T) {
			f := newTrim(t, "", 8)
			f.limitGB = 6
			plan := f.plan(t)
			f.wrapLog(test.log)
			state := f.run(t, plan)
			if !strings.Contains(state.Error, "cleanup log cannot be written") || state.Result == nil {
				t.Fatalf("state: %+v", state)
			}
			if got := state.Result.Outcomes[0]; got.Count != int64(test.removed) || got.Skipped == "" {
				t.Fatalf("outcome: %+v", got)
			}
			f.left(t, test.removed)
			// Whatever is gone was announced in the log first.
			entries := f.log(t)
			for i := range test.removed {
				if !slices.ContainsFunc(entries, func(e cleanLogEntry) bool { return e.Event == logRemoving && samePath(e.Path, f.paths[i]) }) {
					t.Fatalf("%s is gone without a record: %+v", f.paths[i], entries)
				}
			}
		})
	}
}

func TestApplyRemovesNothingWhenTheLogCannotBeOpened(t *testing.T) {
	f := newTrim(t, "", 8)
	f.limitGB = 6
	plan := f.plan(t)
	if err := os.Mkdir(filepath.Join(f.data, "disk-cleanup.log"), 0o750); err != nil {
		t.Fatal(err)
	}
	if state := f.run(t, plan); !strings.Contains(state.Error, "nothing was removed") {
		t.Fatalf("state: %+v", state)
	}
	f.left(t, 0)
}

// An entry Go evicted between the plan and the apply is not in the fresh total,
// so it must not be taken off it again.
func TestTrimCountsAnEvictedEntryOnce(t *testing.T) {
	t.Run("evicted before the apply", func(t *testing.T) {
		f := newTrim(t, "", 8)
		f.limitGB = 6
		plan := f.plan(t)
		if err := os.Remove(f.paths[0]); err != nil {
			t.Fatal(err)
		}
		got := f.apply(t, plan)
		// 875 bytes are left; three more bring it to 575, under 600.
		if got.Count != 3 || !strings.Contains(got.Skipped, "1 files were already gone") {
			t.Fatalf("outcome: %+v", got)
		}
		f.left(t, 4)
	})
	t.Run("evicted while it runs", func(t *testing.T) {
		f := newTrim(t, "", 8)
		f.limitGB = 6
		plan := f.plan(t)
		f.wrapLog(&testLog{onWrite: func(entry cleanLogEntry) {
			if entry.Event == logRemoving && samePath(entry.Path, f.paths[0]) {
				if err := os.Remove(f.paths[1]); err != nil {
					t.Error(err)
				}
			}
		}})
		got := f.apply(t, plan)
		if got.Count != 3 || !strings.Contains(got.Skipped, "1 files were already gone") {
			t.Fatalf("outcome: %+v", got)
		}
		f.left(t, 4)
	})
}

func TestTrimWaitsForGoAndSkipsEntriesUsedSinceThePlan(t *testing.T) {
	for _, tool := range []string{"go.exe", "compile", "link.exe", "vet"} {
		f := newTrim(t, "", 4)
		f.limitGB = 1
		plan := f.plan(t)
		f.processes = []runningProcess{{pid: 7, name: tool}}
		if got := f.apply(t, plan); got.Removed || !strings.Contains(got.Skipped, "Go is running") {
			t.Fatalf("%s: %+v", tool, got)
		}
		f.left(t, 0)
	}

	f := newTrim(t, "", 4)
	f.limitGB = 1
	plan := f.plan(t)
	f.processErr = errors.New("denied")
	if got := f.apply(t, plan); got.Removed || got.Skipped == "" {
		t.Fatalf("unknown processes: %+v", got)
	}
	f.left(t, 0)

	f.processErr = nil
	plan = f.plan(t)
	// Go renews an entry's time when it uses it.
	now := time.Now()
	if err := os.Chtimes(f.paths[0], now, now); err != nil {
		t.Fatal(err)
	}
	if got := f.apply(t, plan); !got.Removed || !strings.Contains(got.Skipped, "used or changed") {
		t.Fatalf("outcome: %+v", got)
	}
	assertExists(t, f.paths[0])
	assertGone(t, f.paths[1])
}

func TestTrimKeepsACacheItCannotTrust(t *testing.T) {
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, strings.Repeat("ab", 32)+"-a"), 100)
	for name, spoil := range map[string]func(t *testing.T, dir string){
		"a junction as a shard": func(t *testing.T, dir string) { linkDir(t, outside, filepath.Join(dir, "ab")) },
		"a foreign file":        func(t *testing.T, dir string) { writeFile(t, filepath.Join(dir, "00", ".env"), 1) },
		"a name in the wrong shard": func(t *testing.T, dir string) {
			writeFile(t, filepath.Join(dir, "00", strings.Repeat("ab", 32)+"-a"), 1)
		},
		"a folder in an executable folder": func(t *testing.T, dir string) {
			writeFile(t, filepath.Join(dir, "cd", "cd"+strings.Repeat("0", 62)+"-d", "sub", "x"), 1)
		},
		"an executable folder as -a": func(t *testing.T, dir string) {
			writeFile(t, filepath.Join(dir, "00", "00"+strings.Repeat("1", 62)+"-a", "tool"), 1)
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newTrim(t, "", 4)
			f.limitGB = 1
			plan := f.plan(t)
			spoil(t, f.dir)
			if got := f.apply(t, plan); got.Removed || got.Skipped == "" {
				t.Fatalf("outcome: %+v", got)
			}
			if again := f.plan(t); len(again.Items) != 0 || len(again.Kept) != 1 || again.Kept[0].Reason == "" {
				t.Fatalf("planned: %+v, kept %+v", again.Items, again.Kept)
			}
			f.left(t, 0)
			assertExists(t, filepath.Join(outside, strings.Repeat("ab", 32)+"-a"))
		})
	}
}

func TestTrimWorksPast260Characters(t *testing.T) {
	data := filepath.Join(t.TempDir(), strings.Repeat("g", 120), strings.Repeat("h", 120), "data")
	f := newTrim(t, data, 3)
	f.limitGB = 1
	if got := f.apply(t, f.plan(t)); !got.Removed || got.Count != 3 {
		t.Fatalf("outcome: %+v", got)
	}
	f.left(t, 3)
}
