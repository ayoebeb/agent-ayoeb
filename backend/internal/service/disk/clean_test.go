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

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
)

// cleanFixture is a report fixture with a cleanup service on it. Worktrees are
// removed by the real git adapter, behind the checks the session manager asks.
type cleanFixture struct {
	*fixture
	service   *Service
	processes []runningProcess
	// processErr fails the process list.
	processErr error
	terminals  map[domain.SessionID]bool
	limitGB    int
	now        time.Time
	// beforeRemove runs between the first and the final check of a removal.
	beforeRemove func()
}

type terminalStore struct {
	*fakeStore
	open map[domain.SessionID]bool
}

func (s terminalStore) SelectShellTerminalsBySessionID(_ context.Context, id domain.SessionID) ([]shellterm.ShellTerminalRecord, error) {
	if s.open[id] {
		return []shellterm.ShellTerminalRecord{{}}, nil
	}
	return nil, nil
}

func newCleanFixture(t *testing.T) *cleanFixture {
	t.Helper()
	f := &cleanFixture{fixture: newFixture(t), terminals: map[domain.SessionID]bool{}, now: time.Now()}
	f.build(t)
	return f
}

// build makes the service anew, for a fixture whose data dir has been moved.
func (f *cleanFixture) build(t *testing.T) {
	t.Helper()
	workspace, err := gitworktree.New(gitworktree.Options{
		ManagedRoot:  filepath.Join(f.data, "worktrees"),
		RepoResolver: gitworktree.StaticRepoResolver{"proj": f.repo},
	})
	if err != nil {
		t.Fatal(err)
	}
	f.service = New(context.Background(), Deps{
		Store: terminalStore{fakeStore: f.store, open: f.terminals}, DataDir: f.data,
		HomeDir: filepath.Join(f.root, "home"), TempDir: filepath.Join(f.root, "temp"),
		Getenv:         func(string) string { return "" },
		Now:            func() time.Time { return f.now },
		GoCacheLimitGB: func(context.Context) (int, error) { return f.limitGB, nil },
		listProcesses: func(context.Context) ([]runningProcess, error) {
			return f.processes, f.processErr
		},
		gigabyte: 100,
		RemoveWorkspace: func(ctx context.Context, id domain.SessionID, verify, noTerminal func(context.Context) error) error {
			if err := verify(ctx); err != nil {
				return err
			}
			if err := noTerminal(ctx); err != nil {
				return err
			}
			if f.beforeRemove != nil {
				f.beforeRemove()
			}
			if err := verify(ctx); err != nil {
				return err
			}
			for _, session := range f.store.sessions {
				if session.ID == id {
					return workspace.RemoveClean(ctx, ports.WorkspaceInfo{
						Path: session.Metadata.WorkspacePath, SessionID: id, ProjectID: "proj", RepoPath: f.repo,
					})
				}
			}
			return errors.New("no such session")
		},
	})
}

// ended makes a worktree of a terminated session whose pull request is merged:
// the one kind a cleanup removes.
func (f *cleanFixture) ended(t *testing.T, id string) string {
	t.Helper()
	path := f.worktree(t, f.managed(id), "ao/"+id+"/root")
	f.session(id, path, true)
	f.pr(t, id, len(f.store.sessions), prMerged, path)
	return path
}

func (f *cleanFixture) plan(t *testing.T) CleanPlan {
	t.Helper()
	f.service.PlanCleanup()
	f.service.WaitCleanup()
	state := f.service.CleanState()
	if state.Plan == nil {
		t.Fatalf("no plan: %+v", state)
	}
	return *state.Plan
}

func (f *cleanFixture) apply(t *testing.T, plan CleanPlan) CleanResult {
	t.Helper()
	if _, err := f.service.ApplyCleanup(plan.ID); err != nil {
		t.Fatal(err)
	}
	f.service.WaitCleanup()
	state := f.service.CleanState()
	if state.Result == nil || state.Error != "" {
		t.Fatalf("apply: %+v", state)
	}
	return *state.Result
}

func planned(plan CleanPlan, path string) bool {
	return slices.ContainsFunc(plan.Items, func(item CleanItem) bool {
		return item.Kind == CleanWorktree && samePath(item.Path, path)
	})
}

func keptReason(plan CleanPlan, path string) string {
	for _, kept := range plan.Kept {
		if samePath(kept.Path, path) {
			return kept.Reason
		}
	}
	return ""
}

func outcomeFor(t *testing.T, result CleanResult, kind CleanKind) CleanOutcome {
	t.Helper()
	for _, outcome := range result.Outcomes {
		if outcome.Kind == kind {
			return outcome
		}
	}
	t.Fatalf("no %s outcome in %+v", kind, result.Outcomes)
	return CleanOutcome{}
}

func logEntries(t *testing.T, f *cleanFixture) []cleanLogEntry {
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

func TestPlanRemovesNothingAndApplyRemovesTheWorktreeKeepingItsBranch(t *testing.T) {
	f := newCleanFixture(t)
	done := f.ended(t, "proj-1")
	writeFile(t, filepath.Join(done, "node_modules", "dep", "index.js"), 5000)
	before := snapshot(t, done)

	plan := f.plan(t)
	if !planned(plan, done) {
		t.Fatalf("not planned: items %+v, kept %+v", plan.Items, plan.Kept)
	}
	if !slices.Equal(before, snapshot(t, done)) || len(logEntries(t, f)) != 0 {
		t.Fatal("the plan changed something")
	}
	if _, err := f.service.ApplyCleanup("not-this-plan"); !errors.Is(err, ErrPlanNotFound) {
		t.Fatalf("another id: %v", err)
	}
	assertExists(t, done)

	result := f.apply(t, plan)
	if got := outcomeFor(t, result, CleanWorktree); !got.Removed || got.Bytes < 5000 || got.Skipped != "" {
		t.Fatalf("outcome: %+v", got)
	}
	assertGone(t, done)
	gitRun(t, f.repo, "rev-parse", "--verify", "refs/heads/ao/proj-1/root")
	entries := logEntries(t, f)
	if len(entries) != 1 || entries[0].Time.IsZero() || !samePath(entries[0].Path, done) ||
		entries[0].Bytes < 5000 || entries[0].Reason == "" || entries[0].SessionID != "proj-1" || entries[0].PlanID != plan.ID {
		t.Fatalf("log: %+v", entries)
	}
	if _, err := f.service.ApplyCleanup(plan.ID); !errors.Is(err, ErrPlanNotFound) {
		t.Fatalf("a plan applied twice: %v", err)
	}
}

func TestPlanExpires(t *testing.T) {
	f := newCleanFixture(t)
	done := f.ended(t, "proj-1")
	plan := f.plan(t)
	f.now = f.now.Add(planTTL)
	if _, err := f.service.ApplyCleanup(plan.ID); !errors.Is(err, ErrPlanExpired) {
		t.Fatalf("an old plan: %v", err)
	}
	assertExists(t, done)
}

// Every rule keeps the whole directory.
func TestCleanupKeepsWorktreesThatAnyRuleHolds(t *testing.T) {
	cases := map[string]func(t *testing.T, f *cleanFixture, id, path string){
		"the session has not ended": func(_ *testing.T, f *cleanFixture, _, _ string) {
			f.store.sessions[len(f.store.sessions)-1].IsTerminated = false
		},
		"a pull request closed without merge": func(t *testing.T, f *cleanFixture, id, path string) {
			f.pr(t, id, 90, prClosed, path)
		},
		"an open pull request": func(t *testing.T, f *cleanFixture, id, path string) { f.pr(t, id, 91, prOpen, path) },
		"no pull request": func(_ *testing.T, f *cleanFixture, id, _ string) {
			delete(f.store.prs, domain.SessionID(id))
		},
		"uncommitted work": func(t *testing.T, _ *cleanFixture, _, path string) {
			writeFile(t, filepath.Join(path, "bin", "tool.sh"), 3)
		},
		"untracked work": func(t *testing.T, _ *cleanFixture, _, path string) {
			writeFile(t, filepath.Join(path, "notes.txt"), 3)
		},
		"unpushed work": func(t *testing.T, _ *cleanFixture, _, path string) {
			writeFile(t, filepath.Join(path, "work.txt"), 3)
			gitRun(t, path, "add", ".")
			gitRun(t, path, "commit", "-m", "only here")
		},
		"a detached HEAD": func(t *testing.T, _ *cleanFixture, _, path string) { gitRun(t, path, "checkout", "--detach") },
		"a git lock":      func(t *testing.T, f *cleanFixture, _, path string) { gitRun(t, f.repo, "worktree", "lock", path) },
		"an ignored .env": func(t *testing.T, _ *cleanFixture, _, path string) { writeFile(t, filepath.Join(path, ".env"), 3) },
		"an ignored .envrc": func(t *testing.T, f *cleanFixture, _, path string) {
			if err := os.WriteFile(filepath.Join(f.repo, ".git", "info", "exclude"), []byte(".envrc\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			writeFile(t, filepath.Join(path, ".envrc"), 3)
		},
		"an ignored .env.production in a build folder": func(t *testing.T, _ *cleanFixture, _, path string) {
			writeFile(t, filepath.Join(path, "node_modules", ".env.production"), 3)
		},
		"a package's own settings file": func(t *testing.T, _ *cleanFixture, _, path string) {
			writeFile(t, filepath.Join(path, "node_modules", "dep", ".env"), 3)
		},
		"an open terminal": func(_ *testing.T, f *cleanFixture, id, _ string) { f.terminals[domain.SessionID(id)] = true },
		"a process inside": func(_ *testing.T, f *cleanFixture, _, path string) {
			f.processes = []runningProcess{{pid: 4242, name: "node", cwd: path}}
		},
		"processes that cannot be listed": func(_ *testing.T, f *cleanFixture, _, _ string) { f.processErr = errors.New("denied") },
		"pull requests that cannot be read": func(_ *testing.T, f *cleanFixture, _, _ string) {
			f.store.prErr = errors.New("database is locked")
		},
	}
	for name, hold := range cases {
		t.Run(name, func(t *testing.T) {
			// Once before the plan, which must not list it, and once after, which
			// the check before removal must catch.
			for _, afterPlan := range []bool{false, true} {
				f := newCleanFixture(t)
				path := f.ended(t, "proj-1")
				var plan CleanPlan
				if afterPlan {
					plan = f.plan(t)
					if !planned(plan, path) {
						t.Fatalf("not planned before the change: %+v", plan.Kept)
					}
				}
				hold(t, f, "proj-1", path)
				if !afterPlan {
					plan = f.plan(t)
					if planned(plan, path) || keptReason(plan, path) == "" {
						t.Fatalf("planned: %+v; kept %+v", plan.Items, plan.Kept)
					}
				}
				result := f.apply(t, plan)
				for _, outcome := range result.Outcomes {
					if outcome.Kind == CleanWorktree && (outcome.Removed || outcome.Skipped == "") {
						t.Fatalf("after plan %v: %+v", afterPlan, outcome)
					}
				}
				assertExists(t, filepath.Join(path, "bin", "tool.sh"))
				if len(logEntries(t, f)) != 0 {
					t.Fatalf("logged a removal: %+v", logEntries(t, f))
				}
			}
		})
	}
}

// The last check runs right before the directory goes, after the teardown steps.
func TestCleanupChecksAgainRightBeforeRemoving(t *testing.T) {
	f := newCleanFixture(t)
	path := f.ended(t, "proj-1")
	plan := f.plan(t)
	f.beforeRemove = func() { writeFile(t, filepath.Join(path, "late.txt"), 3) }
	got := outcomeFor(t, f.apply(t, plan), CleanWorktree)
	if got.Removed || !strings.Contains(got.Skipped, "untracked") {
		t.Fatalf("outcome: %+v", got)
	}
	assertExists(t, filepath.Join(path, "late.txt"))
}

// Removal never follows a junction or symlink: what it points at stays.
func TestCleanupNeverFollowsLinksOutOfAWorktree(t *testing.T) {
	f := newCleanFixture(t)
	path := f.ended(t, "proj-1")
	outside := filepath.Join(f.root, "outside")
	writeFile(t, filepath.Join(outside, "precious.txt"), 7)
	writeFile(t, filepath.Join(outside, "deeper", "also.txt"), 7)
	linkDir(t, outside, filepath.Join(path, "node_modules", "linked"))
	linkDir(t, outside, filepath.Join(path, "node_modules", "pkg", "node_modules", "dep"))
	got := outcomeFor(t, f.apply(t, f.plan(t)), CleanWorktree)
	if !got.Removed {
		t.Fatalf("outcome: %+v", got)
	}
	assertGone(t, path)
	assertExists(t, filepath.Join(outside, "precious.txt"))
	assertExists(t, filepath.Join(outside, "deeper", "also.txt"))
}

// Paths past Windows' 260 characters are seen and removed like any other, and
// untracked work down there still holds the worktree.
func TestCleanupHandlesLongPaths(t *testing.T) {
	f := newCleanFixture(t)
	long := filepath.Join(strings.Repeat("d", 90), strings.Repeat("e", 90), strings.Repeat("f", 90))
	done := f.ended(t, "proj-1")
	writeFile(t, filepath.Join(done, "node_modules", long, "index.js"), 9)
	held := f.ended(t, "proj-2")
	writeFile(t, filepath.Join(held, "src", long, "only-here.txt"), 9)

	plan := f.plan(t)
	if !planned(plan, done) || planned(plan, held) {
		t.Fatalf("items %+v; kept %+v", plan.Items, plan.Kept)
	}
	f.apply(t, plan)
	assertGone(t, done)
	assertExists(t, filepath.Join(held, "src", long, "only-here.txt"))
}

func TestApplyRemovesNothingWhenTheLogCannotBeWritten(t *testing.T) {
	f := newCleanFixture(t)
	path := f.ended(t, "proj-1")
	plan := f.plan(t)
	if err := os.Mkdir(filepath.Join(f.data, "disk-cleanup.log"), 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.ApplyCleanup(plan.ID); err != nil {
		t.Fatal(err)
	}
	f.service.WaitCleanup()
	if state := f.service.CleanState(); !strings.Contains(state.Error, "nothing was removed") {
		t.Fatalf("state: %+v", state)
	}
	assertExists(t, path)
}

// cacheOf builds a Go cache of one entry per age, 100 bytes each, oldest first,
// and returns their paths.
func cacheOf(t *testing.T, f *cleanFixture, entries int) (dir string, paths []string) {
	t.Helper()
	dir = filepath.Join(filepath.Dir(f.data), "tools", "gocache")
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "README"), []byte(goCacheReadme+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(dir, "trim.txt"), 5)
	// A cached `go run` executable: Go's own, never trimmed.
	writeFile(t, filepath.Join(dir, "cd", "cd"+strings.Repeat("0", 62)+"-d", "tool.exe"), 100)
	old := time.Now().Add(-100 * time.Hour)
	for i := range entries {
		shard := []string{"00", "7f", "ff"}[i%3]
		suffix := []string{"-a", "-d"}[i%2]
		path := filepath.Join(dir, shard, shard+strings.Repeat("0", 60)+fmt.Sprintf("%02d", i)+suffix)
		writeFile(t, path, 100)
		at := old.Add(time.Duration(i) * time.Hour)
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
		paths = append(paths, path)
	}
	return dir, paths
}

func TestGoCacheTrimTakesTheOldestEntriesDownToTheLimit(t *testing.T) {
	f := newCleanFixture(t)
	dir, paths := cacheOf(t, f, 8)
	// 8 entries and the executable are 900 bytes plus README and trim.txt; a
	// limit of 6 "GB" of 100 bytes wants the four oldest gone.
	f.limitGB = 6
	plan := f.plan(t)
	if len(plan.Items) != 1 || plan.Items[0].Kind != CleanGoCache || plan.Items[0].Count != 4 || plan.FreesBytes != 400 {
		t.Fatalf("plan: %+v kept %+v", plan.Items, plan.Kept)
	}
	for _, path := range paths {
		assertExists(t, path)
	}
	got := outcomeFor(t, f.apply(t, plan), CleanGoCache)
	if !got.Removed || got.Count != 4 || got.Bytes != 400 {
		t.Fatalf("outcome: %+v", got)
	}
	for _, path := range paths[:4] {
		assertGone(t, path)
	}
	for _, path := range paths[4:] {
		assertExists(t, path)
	}
	assertExists(t, filepath.Join(dir, "README"))
	assertExists(t, filepath.Join(dir, "trim.txt"))
	assertExists(t, filepath.Join(dir, "00"))
	assertExists(t, filepath.Join(dir, "cd", "cd"+strings.Repeat("0", 62)+"-d", "tool.exe"))
	entries := logEntries(t, f)
	if len(entries) != 4 || !samePath(entries[0].Path, paths[0]) || entries[0].Bytes != 100 || entries[0].Reason == "" {
		t.Fatalf("log: %+v", entries)
	}
}

func TestGoCacheTrimWaitsForGoAndSkipsEntriesUsedSinceThePlan(t *testing.T) {
	for _, tool := range []string{"go.exe", "compile", "link.exe", "vet"} {
		f := newCleanFixture(t)
		_, paths := cacheOf(t, f, 4)
		f.limitGB = 1
		plan := f.plan(t)
		f.processes = []runningProcess{{pid: 7, name: tool}}
		if got := outcomeFor(t, f.apply(t, plan), CleanGoCache); got.Removed || !strings.Contains(got.Skipped, "Go is running") {
			t.Fatalf("%s: %+v", tool, got)
		}
		for _, path := range paths {
			assertExists(t, path)
		}
	}

	f := newCleanFixture(t)
	_, paths := cacheOf(t, f, 4)
	f.limitGB = 1
	plan := f.plan(t)
	f.processErr = errors.New("denied")
	if got := outcomeFor(t, f.apply(t, plan), CleanGoCache); got.Removed || got.Skipped == "" {
		t.Fatalf("unknown processes: %+v", got)
	}

	f.processErr = nil
	plan = f.plan(t)
	// Go renews an entry's time when it uses it.
	now := time.Now()
	if err := os.Chtimes(paths[0], now, now); err != nil {
		t.Fatal(err)
	}
	got := outcomeFor(t, f.apply(t, plan), CleanGoCache)
	if !got.Removed || !strings.Contains(got.Skipped, "used or changed") {
		t.Fatalf("outcome: %+v", got)
	}
	assertExists(t, paths[0])
	assertGone(t, paths[1])
}

func TestGoCacheTrimKeepsACacheItCannotTrust(t *testing.T) {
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
			f := newCleanFixture(t)
			dir, paths := cacheOf(t, f, 4)
			f.limitGB = 1
			plan := f.plan(t)
			spoil(t, dir)
			if got := outcomeFor(t, f.apply(t, plan), CleanGoCache); got.Removed || got.Skipped == "" {
				t.Fatalf("outcome: %+v", got)
			}
			if again := f.plan(t); len(again.Items) != 0 || keptReason(again, dir) == "" {
				t.Fatalf("planned: %+v", again.Items)
			}
			for _, path := range paths {
				assertExists(t, path)
			}
			assertExists(t, filepath.Join(outside, strings.Repeat("ab", 32)+"-a"))
		})
	}
}

func TestGoCacheTrimWorksPast260Characters(t *testing.T) {
	f := newCleanFixture(t)
	f.data = filepath.Join(f.root, strings.Repeat("g", 120), strings.Repeat("h", 120), "data")
	if err := os.MkdirAll(f.data, 0o750); err != nil {
		t.Fatal(err)
	}
	f.build(t)
	_, paths := cacheOf(t, f, 3)
	f.limitGB = 1
	if got := outcomeFor(t, f.apply(t, f.plan(t)), CleanGoCache); !got.Removed || got.Count != 3 {
		t.Fatalf("outcome: %+v", got)
	}
	assertGone(t, paths[0])
}

// fakeCleanStore is the database as the cleanup sees it.
type fakeCleanStore struct {
	ended  []domain.EndedSessionEvents
	space  domain.DatabaseSpace
	cutoff time.Time
	pruned []domain.SessionID
}

func (s *fakeCleanStore) PrunableProviderEvents(_ context.Context, before time.Time) ([]domain.EndedSessionEvents, error) {
	s.cutoff = before
	return s.ended, nil
}

func (s *fakeCleanStore) PruneProviderEvents(_ context.Context, session domain.EndedSessionEvents) (int64, int64, error) {
	s.pruned = append(s.pruned, session.SessionID)
	s.space.FreePages += session.Bytes / s.space.PageSize
	return session.Rows, session.Bytes, nil
}

func (s *fakeCleanStore) DatabaseSpace(context.Context) (domain.DatabaseSpace, error) {
	return s.space, nil
}

func (s *fakeCleanStore) IncrementalVacuum(_ context.Context, pages int64) error {
	s.space.FreePages = max(0, s.space.FreePages-pages)
	return nil
}

func (s *fakeCleanStore) CheckpointPassive(context.Context) error { return nil }

func TestDatabaseCleanupPrunesWeekOldSessionsThenReturnsTheSpaceInSteps(t *testing.T) {
	f := newCleanFixture(t)
	store := &fakeCleanStore{
		space: domain.DatabaseSpace{PageSize: 4096, Incremental: true},
		ended: []domain.EndedSessionEvents{{SessionID: "proj-1", EndedAt: f.now.Add(-8 * 24 * time.Hour), Rows: 10, Bytes: 40 << 20}},
	}
	f.service.deps.CleanStore = store
	plan := f.plan(t)
	kinds := []CleanKind{}
	for _, item := range plan.Items {
		kinds = append(kinds, item.Kind)
	}
	if !slices.Equal(kinds, []CleanKind{CleanDatabaseEvents, CleanDatabaseSpace}) || len(store.pruned) != 0 {
		t.Fatalf("plan: %+v, pruned %v", plan.Items, store.pruned)
	}
	if got := f.now.Sub(store.cutoff); got != 7*24*time.Hour {
		t.Fatalf("keeps %v", got)
	}
	result := f.apply(t, plan)
	if got := outcomeFor(t, result, CleanDatabaseEvents); got.Count != 10 || got.Bytes != 40<<20 {
		t.Fatalf("events: %+v", got)
	}
	if got := outcomeFor(t, result, CleanDatabaseSpace); !got.Removed || got.Bytes != 40<<20 || store.space.FreePages != 0 {
		t.Fatalf("space: %+v, free %d", got, store.space.FreePages)
	}
	if entries := logEntries(t, f); len(entries) != 2 || entries[0].SessionID != "proj-1" || entries[0].Bytes != 40<<20 {
		t.Fatalf("log: %+v", entries)
	}

	// A database that cannot give space back in steps is never rewritten.
	store.space = domain.DatabaseSpace{PageSize: 4096, FreePages: 1 << 20}
	for _, item := range f.plan(t).Items {
		if item.Kind == CleanDatabaseSpace {
			t.Fatalf("planned a rewrite: %+v", item)
		}
	}
}
