package usage

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// ageTree makes files and directories look untouched for an hour, as the
// transcript of a session that is asleep does (a state this recent is never
// memoized, see reconcileRacyWindow).
func ageTree(t *testing.T, paths ...string) {
	t.Helper()
	old := time.Now().Add(-time.Hour)
	for _, path := range paths {
		if _, err := os.Stat(path); err != nil {
			continue
		}
		mustNoError(t, os.Chtimes(path, old, old))
	}
}

func transcriptRecord(t *testing.T, native, cwd string) string {
	t.Helper()
	cwdJSON, err := json.Marshal(cwd)
	mustNoError(t, err)
	return fmt.Sprintf(`{"type":"user","sessionId":%q,"cwd":%s}`+"\n", native, cwdJSON)
}

type asleepClaude struct {
	store   *sqlite.Store
	root    string
	work    string
	session domain.SessionRecord
	native  string
}

func (a asleepClaude) projectDir() string { return filepath.Join(a.root, "encoded-worktree") }
func (a asleepClaude) main() string       { return filepath.Join(a.projectDir(), a.native+".jsonl") }
func (a asleepClaude) age(t *testing.T) {
	ageTree(t, a.main(), filepath.Join(a.projectDir(), a.native, "subagents"), filepath.Join(a.projectDir(), a.native), a.projectDir())
	entries, _ := os.ReadDir(filepath.Join(a.projectDir(), a.native, "subagents"))
	for _, e := range entries {
		ageTree(t, filepath.Join(a.projectDir(), a.native, "subagents", e.Name()))
	}
	entries, _ = os.ReadDir(a.projectDir())
	for _, e := range entries {
		ageTree(t, filepath.Join(a.projectDir(), e.Name()))
	}
	ageTree(t, a.projectDir())
}

// seedAsleepClaude seeds a live-but-idle Claude session with an active binding
// and an hour-old transcript, in store but on the given shared files.
func seedAsleepClaude(t *testing.T, store *sqlite.Store, root, work, native string) asleepClaude {
	t.Helper()
	session := seedContinuationSession(t, store, root, work, native)
	seedCollectorUsageBinding(t, store, session, native, domain.UsageBindingActive, time.Unix(1700000000, 0).UTC(), "")
	a := asleepClaude{store: store, root: root, work: work, session: session, native: native}
	a.age(t)
	return a
}

func memoCounts(c *Collector) (skipped, ran int64) {
	c.reconcileMemo.mu.Lock()
	defer c.reconcileMemo.mu.Unlock()
	return c.reconcileMemo.skipped, c.reconcileMemo.ran
}

// usageShape is everything a reconcile stores about bindings and sources,
// minus ids and timestamps, so two stores can be compared.
func usageShape(t *testing.T, store *sqlite.Store, sessionID domain.SessionID) string {
	t.Helper()
	bindings, err := store.ListUsageBindingsForSession(context.Background(), sessionID)
	mustNoError(t, err)
	var lines []string
	for _, b := range bindings {
		lines = append(lines, fmt.Sprintf("binding %s %s %q", b.NativeRootID, b.State, b.LastErrorCode))
		sources, err := store.ListUsageSourcesForBinding(context.Background(), b.ID)
		mustNoError(t, err)
		for _, s := range sources {
			lines = append(lines, fmt.Sprintf("source %s %s %s %s gen=%d off=%d %s idset=%v",
				b.NativeRootID, s.Kind, s.SubagentID, filepath.Base(s.ArtifactPath), s.Generation, s.ByteOffset, s.State, s.FileIdentity != ""))
		}
	}
	sort.Strings(lines)
	return strings.Join(lines, "\n")
}

func TestReconcileSkipsAnUnchangedAsleepBindingAndTouchesNothing(t *testing.T) {
	ctx := context.Background()
	store := collectorTestStore(t)
	a := seedAsleepClaude(t, store, t.TempDir(), t.TempDir(), "native-a")
	c := NewCollector(store, SourceRoots{ClaudeProjects: a.root}, nil)

	mustNoError(t, c.ReconcileSources(ctx, 8))
	skipped, ran := memoCounts(c)
	if skipped != 0 || ran != 1 {
		t.Fatalf("first pass skipped=%d ran=%d, want 0/1", skipped, ran)
	}
	before := usageShape(t, store, a.session.ID)
	bindingsBefore, _ := store.ListUsageBindingsForSession(ctx, a.session.ID)

	mustNoError(t, c.ReconcileSources(ctx, 8))
	mustNoError(t, c.ReconcileSources(ctx, 8))
	skipped, ran = memoCounts(c)
	if skipped != 2 || ran != 1 {
		t.Fatalf("after two idle passes skipped=%d ran=%d, want 2/1", skipped, ran)
	}
	if after := usageShape(t, store, a.session.ID); after != before {
		t.Fatalf("a skipped pass changed stored usage state:\nbefore:\n%s\nafter:\n%s", before, after)
	}
	bindingsAfter, _ := store.ListUsageBindingsForSession(ctx, a.session.ID)
	if !bindingsAfter[0].UpdatedAt.Equal(bindingsBefore[0].UpdatedAt) {
		t.Fatalf("a skipped pass rewrote the binding (updated_at %v -> %v)", bindingsBefore[0].UpdatedAt, bindingsAfter[0].UpdatedAt)
	}
}

// Break caught: every pass re-globbed every project directory for each
// sleeping session. The cost must not grow with sessions that did not change.
func TestReconcileWorkForSleepingSessionsDoesNotRepeat(t *testing.T) {
	ctx := context.Background()
	store := collectorTestStore(t)
	root := t.TempDir()
	const sleeping = 25
	for i := 0; i < sleeping; i++ {
		work := t.TempDir()
		a := seedAsleepClaude(t, store, root, work, fmt.Sprintf("native-sleep-%02d", i))
		// Each session gets its own project directory, like Claude does.
		own := filepath.Join(root, fmt.Sprintf("proj-%02d", i))
		mustNoError(t, os.Rename(a.projectDir(), own))
		ageTree(t, own)
	}
	c := NewCollector(store, SourceRoots{ClaudeProjects: root}, nil)
	mustNoError(t, c.ReconcileSources(ctx, -1))
	_, ran := memoCounts(c)
	mustNoError(t, c.ReconcileSources(ctx, -1))
	mustNoError(t, c.ReconcileSources(ctx, -1))
	skipped, ranAfter := memoCounts(c)
	if ranAfter != ran {
		t.Fatalf("idle passes ran %d more full reconciles, want 0", ranAfter-ran)
	}
	if skipped != 2*ran {
		t.Fatalf("skipped = %d over two idle passes of %d bindings, want %d", skipped, ran, 2*ran)
	}
}

func TestReconcileLeavesEndedSessionsWithCompleteSourcesAlone(t *testing.T) {
	ctx := context.Background()
	store := collectorTestStore(t)
	root, work := t.TempDir(), t.TempDir()
	session := collectorTestSessionWithActivity(t, store, domain.HarnessClaudeCode, "native-done", true, domain.ActivityExited)
	seedCollectorUsageBinding(t, store, session, "native-done", domain.UsageBindingComplete, time.Unix(1700000000, 0).UTC(), "")
	writeUsageFixture(t, filepath.Join(root, "p", "native-done.jsonl"), transcriptRecord(t, "native-done", work))
	c := NewCollector(store, SourceRoots{ClaudeProjects: root}, nil)
	mustNoError(t, c.ReconcileSources(ctx, -1))
	if skipped, ran := memoCounts(c); skipped != 0 || ran != 0 {
		t.Fatalf("an ended session with complete sources was looked at: skipped=%d ran=%d", skipped, ran)
	}
}

func TestReconcileDoesNotMemoizeAStateThatIsStillMoving(t *testing.T) {
	ctx := context.Background()
	store := collectorTestStore(t)
	a := seedAsleepClaude(t, store, t.TempDir(), t.TempDir(), "native-a")
	// A live session keeps writing: its mtime is within the racy window.
	now := time.Now()
	mustNoError(t, os.Chtimes(a.main(), now, now))
	c := NewCollector(store, SourceRoots{ClaudeProjects: a.root}, nil)
	for i := 0; i < 3; i++ {
		mustNoError(t, c.ReconcileSources(ctx, 8))
	}
	if skipped, ran := memoCounts(c); skipped != 0 || ran != 3 {
		t.Fatalf("skipped=%d ran=%d for a transcript written just now, want 0/3", skipped, ran)
	}
	// It cannot be skipped, but it no longer re-globs every project directory.
	c.reconcileMemo.mu.Lock()
	globs := c.reconcileMemo.globs
	c.reconcileMemo.mu.Unlock()
	if globs != 1 {
		t.Fatalf("path discoveries = %d over 3 passes of a known transcript, want 1", globs)
	}
}

func TestReconcileRechecksAfterTheMemoExpires(t *testing.T) {
	ctx := context.Background()
	store := collectorTestStore(t)
	a := seedAsleepClaude(t, store, t.TempDir(), t.TempDir(), "native-a")
	c := NewCollector(store, SourceRoots{ClaudeProjects: a.root}, nil)
	mustNoError(t, c.ReconcileSources(ctx, 8))
	mustNoError(t, c.ReconcileSources(ctx, 8))
	c.now = func() time.Time { return time.Now().Add(reconcileMemoTTL + time.Hour) }
	mustNoError(t, c.ReconcileSources(ctx, 8))
	if skipped, ran := memoCounts(c); skipped != 1 || ran != 2 {
		t.Fatalf("skipped=%d ran=%d, want 1/2 (expired entry re-verified)", skipped, ran)
	}
}

func TestReconcileRechecksWhenAHookTouchedTheSession(t *testing.T) {
	ctx := context.Background()
	store := collectorTestStore(t)
	a := seedAsleepClaude(t, store, t.TempDir(), t.TempDir(), "native-a")
	c := NewCollector(store, SourceRoots{ClaudeProjects: a.root}, nil)
	mustNoError(t, c.ReconcileSources(ctx, 8))
	mustNoError(t, c.ReconcileSources(ctx, 8))
	_ = c.RecordHook(ctx, a.session.ID, HookSignal{Event: "post-tool-use"})
	mustNoError(t, c.ReconcileSources(ctx, 8))
	if skipped, ran := memoCounts(c); skipped != 1 || ran != 2 {
		t.Fatalf("skipped=%d ran=%d, want 1/2", skipped, ran)
	}
}

// A binding listed before the lock was released may have been finalized by the
// time its turn comes; the stale copy must not write its old state back.
func TestReconcileListedBindingIgnoresABindingThatMovedOn(t *testing.T) {
	ctx := context.Background()
	store := collectorTestStore(t)
	a := seedAsleepClaude(t, store, t.TempDir(), t.TempDir(), "native-a")
	listed, err := store.ListUsageBindingsForSession(ctx, a.session.ID)
	mustNoError(t, err)
	_, err = store.UpdateUsageBindingState(ctx, listed[0].ID, domain.UsageBindingComplete, "", time.Now())
	mustNoError(t, err)

	c := NewCollector(store, SourceRoots{ClaudeProjects: a.root}, nil)
	mustNoError(t, c.reconcileListedBinding(ctx, listed[0]))
	got, err := store.ListUsageBindingsForSession(ctx, a.session.ID)
	mustNoError(t, err)
	if got[0].State != domain.UsageBindingComplete {
		t.Fatalf("binding state = %s, want complete (stale copy must not win)", got[0].State)
	}
	if skipped, ran := memoCounts(c); skipped+ran != 0 {
		t.Fatalf("a completed binding was reconciled (skipped=%d ran=%d)", skipped, ran)
	}
}

func TestReconcileReleasesTheLockBetweenBindings(t *testing.T) {
	ctx := context.Background()
	store := collectorTestStore(t)
	a := seedAsleepClaude(t, store, t.TempDir(), t.TempDir(), "native-a")
	c := NewCollector(store, SourceRoots{ClaudeProjects: a.root}, nil)
	bindings, _, err := c.selectDiscoveryBindings(ctx, 8)
	mustNoError(t, err)
	if len(bindings) != 1 {
		t.Fatalf("selected %d bindings, want 1", len(bindings))
	}
	if !c.mu.TryAcquire(1) {
		t.Fatal("selecting the bindings kept the collector lock")
	}
	c.mu.Release(1)
}

// The differential test: the same file changes are applied to a collector that
// keeps its memo and to one that starts cold every pass (the old behaviour).
// Stored bindings and sources must be identical after every step, so the memo
// can neither miss a transcript change nor register anything twice.
func TestReconcileMemoMatchesAColdReconcileThroughEveryTranscriptChange(t *testing.T) {
	ctx := context.Background()
	root, work := t.TempDir(), t.TempDir()
	storeMemo, storeCold := collectorTestStore(t), collectorTestStore(t)
	const native = "native-a"
	memo := seedAsleepClaude(t, storeMemo, root, work, native)
	cold := seedAsleepClaude(t, storeCold, root, work, native)
	memoCollector := NewCollector(storeMemo, SourceRoots{ClaudeProjects: root}, nil)

	pass := func(step string, wantSkip bool) {
		t.Helper()
		skippedBefore, ranBefore := memoCounts(memoCollector)
		mustNoError(t, memoCollector.ReconcileSources(ctx, 8))
		mustNoError(t, NewCollector(storeCold, SourceRoots{ClaudeProjects: root}, nil).ReconcileSources(ctx, 8))
		skipped, ran := memoCounts(memoCollector)
		// A continuation adds a second binding, so count direction, not exact numbers.
		if wantSkip && (skipped <= skippedBefore || ran != ranBefore) {
			t.Fatalf("%s: expected the memo to skip (skipped %d->%d ran %d->%d)", step, skippedBefore, skipped, ranBefore, ran)
		}
		if !wantSkip && ran <= ranBefore {
			t.Fatalf("%s: expected a full reconcile (ran %d->%d)", step, ranBefore, ran)
		}
		if got, want := usageShape(t, storeMemo, memo.session.ID), usageShape(t, storeCold, cold.session.ID); got != want {
			t.Fatalf("%s: memoized state differs from a cold reconcile:\nmemo:\n%s\ncold:\n%s", step, got, want)
		}
	}
	settle := func(step string) {
		t.Helper()
		memo.age(t)
		pass(step+" (settling)", false)
		pass(step+" (idle)", true)
	}

	pass("first pass", false)
	pass("idle", true)
	pass("idle again", true)

	// A continuation transcript appears beside the main one.
	contB := filepath.Join(memo.projectDir(), continuationNativeB+".jsonl")
	writeUsageFixture(t, contB, transcriptRecord(t, continuationNativeB, work))
	pass("continuation appears", false)
	settle("continuation")

	// A subagent transcript appears in a folder that did not exist.
	writeUsageFixture(t, filepath.Join(memo.projectDir(), native, "subagents", "agent-x1.jsonl"), `{"type":"user"}`+"\n")
	pass("first subagent appears", false)
	settle("first subagent")

	// A second subagent appears in the existing folder.
	writeUsageFixture(t, filepath.Join(memo.projectDir(), native, "subagents", "agent-x2.jsonl"), `{"type":"user"}`+"\n")
	pass("second subagent appears", false)
	settle("second subagent")

	// The transcript grows.
	f, err := os.OpenFile(memo.main(), os.O_APPEND|os.O_WRONLY, 0o600)
	mustNoError(t, err)
	_, err = f.WriteString(`{"type":"assistant","sessionId":"` + native + `"}` + "\n")
	mustNoError(t, err)
	mustNoError(t, f.Close())
	pass("transcript grows", false)
	settle("grown")

	// The transcript is replaced by a new file of the same size and mtime
	// (only its identity differs).
	info, err := os.Stat(memo.main())
	mustNoError(t, err)
	dirInfo, err := os.Stat(memo.projectDir())
	mustNoError(t, err)
	body, err := os.ReadFile(memo.main())
	mustNoError(t, err)
	replacement := memo.main() + ".new"
	mustNoError(t, os.WriteFile(replacement, body, 0o600))
	mustNoError(t, os.Chtimes(replacement, info.ModTime(), info.ModTime()))
	mustNoError(t, os.Rename(replacement, memo.main()))
	// Put the directory mtime back too, so identity is the only difference.
	mustNoError(t, os.Chtimes(memo.projectDir(), dirInfo.ModTime(), dirInfo.ModTime()))
	pass("transcript replaced in place", false)
	pass("replaced (idle)", true)

	// The transcript is replaced by different content.
	mustNoError(t, os.WriteFile(replacement, []byte(`{"type":"last-prompt","sessionId":"`+native+`"}`+"\n"), 0o600))
	mustNoError(t, os.Rename(replacement, memo.main()))
	pass("transcript rewritten", false)
	settle("rewritten")

	// The transcript moves to another project directory.
	moved := filepath.Join(root, "moved-worktree")
	mustNoError(t, os.MkdirAll(moved, 0o700))
	mustNoError(t, os.Rename(memo.main(), filepath.Join(moved, native+".jsonl")))
	memo.age(t)
	ageTree(t, filepath.Join(moved, native+".jsonl"), moved)
	pass("transcript moved", false)
	pass("moved (idle)", true)
}
