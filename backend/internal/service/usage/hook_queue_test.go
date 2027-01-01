package usage

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// recordingHooks is a HookRecorder whose RecordHook can be held shut.
type recordingHooks struct {
	mu      sync.Mutex
	gate    chan struct{} // nil = never blocks
	seen    map[domain.SessionID][]string
	unknown map[domain.SessionID]bool
	failOn  string
	entered chan struct{} // receives once per RecordHook call that started
	order   []string      // "hook:<event>" and "finalize" in execution order
}

func newRecordingHooks(gated bool) *recordingHooks {
	r := &recordingHooks{seen: map[domain.SessionID][]string{}, unknown: map[domain.SessionID]bool{}}
	if gated {
		r.gate = make(chan struct{})
	}
	return r
}

func (r *recordingHooks) HookSessionKnown(_ context.Context, id domain.SessionID) error {
	if r.unknown[id] {
		return fmt.Errorf("%w: %s", ErrUsageSessionNotFound, id)
	}
	return nil
}

func (r *recordingHooks) FinalizeSession(_ context.Context, _ domain.SessionID, _ string, _ int64) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.order = append(r.order, "finalize")
	return nil
}

func (r *recordingHooks) ReactivateSession(context.Context, domain.SessionID, string) error {
	return nil
}

func (r *recordingHooks) RecordHook(ctx context.Context, id domain.SessionID, s HookSignal) error {
	if r.entered != nil {
		r.entered <- struct{}{}
	}
	if r.gate != nil {
		select {
		case <-r.gate:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.seen[id] = append(r.seen[id], s.Event)
	r.order = append(r.order, "hook:"+s.Event)
	if s.Event == r.failOn {
		return errors.New("boom")
	}
	return nil
}

func (r *recordingHooks) events(id domain.SessionID) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.seen[id]...)
}

func TestHookQueueAnswersWhileTheCollectorIsBusyAndKeepsOrderPerSession(t *testing.T) {
	rec := newRecordingHooks(true)
	q := NewHookQueue(context.Background(), rec, nil)
	want := []string{"session-start", "pre-tool-use", "post-tool-use", "stop", "session-end"}

	start := time.Now()
	for _, event := range want {
		if err := q.RecordHook(context.Background(), "s1", HookSignal{Event: event}); err != nil {
			t.Fatalf("queue %s: %v", event, err)
		}
	}
	if err := q.RecordHook(context.Background(), "s2", HookSignal{Event: "session-start"}); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(start); took > time.Second {
		t.Fatalf("queueing behind a busy collector took %v, want immediate", took)
	}
	if got := rec.events("s1"); len(got) != 0 {
		t.Fatalf("recorded %v while the collector was busy", got)
	}

	close(rec.gate)
	mustNoError(t, q.Close(context.Background()))
	if got := rec.events("s1"); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("session order = %v, want %v", got, want)
	}
	if got := rec.events("s2"); len(got) != 1 {
		t.Fatalf("other session recorded %v, want its one signal", got)
	}
}

func TestHookQueueReportsAnUnknownSessionToTheCaller(t *testing.T) {
	rec := newRecordingHooks(false)
	rec.unknown["ghost"] = true
	q := NewHookQueue(context.Background(), rec, nil)
	err := q.RecordHook(context.Background(), "ghost", HookSignal{Event: "post-tool-use"})
	if !errors.Is(err, ErrUsageSessionNotFound) {
		t.Fatalf("err = %v, want ErrUsageSessionNotFound", err)
	}
	mustNoError(t, q.Close(context.Background()))
	if got := rec.events("ghost"); len(got) != 0 {
		t.Fatalf("recorded %v for an unknown session", got)
	}
}

func TestHookQueueKeepsDrainingAfterAFailedSignal(t *testing.T) {
	rec := newRecordingHooks(false)
	rec.failOn = "pre-tool-use"
	q := NewHookQueue(context.Background(), rec, nil)
	for _, event := range []string{"pre-tool-use", "post-tool-use"} {
		mustNoError(t, q.RecordHook(context.Background(), "s1", HookSignal{Event: event}))
	}
	mustNoError(t, q.Close(context.Background()))
	if got := rec.events("s1"); len(got) != 2 {
		t.Fatalf("recorded %v, want both signals", got)
	}
}

func TestHookQueueStillRecordsSignalsAcceptedBeforeShutdownAndLateOnes(t *testing.T) {
	rec := newRecordingHooks(true)
	daemonCtx, cancelDaemon := context.WithCancel(context.Background())
	q := NewHookQueue(daemonCtx, rec, nil)
	mustNoError(t, q.RecordHook(context.Background(), "s1", HookSignal{Event: "stop"}))
	cancelDaemon() // daemon shutdown must not drop an acknowledged signal

	done := make(chan error, 1)
	go func() { done <- q.Close(context.Background()) }()
	close(rec.gate)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	// A hook that arrives after Close is recorded synchronously, not lost.
	mustNoError(t, q.RecordHook(context.Background(), "s1", HookSignal{Event: "session-end"}))
	if got := rec.events("s1"); fmt.Sprint(got) != "[stop session-end]" {
		t.Fatalf("recorded %v", got)
	}
}

func TestHookQueueCloseGivesUpAtItsDeadline(t *testing.T) {
	rec := newRecordingHooks(true)
	q := NewHookQueue(context.Background(), rec, nil)
	mustNoError(t, q.RecordHook(context.Background(), "s1", HookSignal{Event: "stop"}))
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := q.Close(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Close = %v, want deadline exceeded", err)
	}
	close(rec.gate)
	mustNoError(t, q.Close(context.Background()))
}

// Break caught: RecordHook takes the collector's one lock, and a reconcile pass
// holds it for seconds, so every tool call of every agent waited for the pass.
// With the queue the hook answers at once and the bookkeeping lands afterwards.
func TestHookQueueDoesNotWaitForTheCollectorLock(t *testing.T) {
	store := collectorTestStore(t)
	const nativeID = "native-queued-hook"
	session := collectorTestSession(t, store, domain.HarnessClaudeCode, nativeID, false)
	collector := NewCollector(store, SourceRoots{}, nil)
	q := NewHookQueue(context.Background(), collector, nil)

	// Stand in for a long reconcile pass.
	mustNoError(t, collector.mu.Acquire(context.Background(), 1))
	start := time.Now()
	mustNoError(t, q.RecordHook(context.Background(), session.ID, HookSignal{
		Event: "session-start", NativeSessionID: nativeID,
	}))
	if took := time.Since(start); took > time.Second {
		collector.mu.Release(1)
		t.Fatalf("hook answered after %v while the lock was held, want immediate", took)
	}
	bindings, err := store.ListUsageBindingsForSession(context.Background(), session.ID)
	mustNoError(t, err)
	if len(bindings) != 0 {
		collector.mu.Release(1)
		t.Fatalf("bindings = %+v before the lock was released", bindings)
	}

	collector.mu.Release(1)
	mustNoError(t, q.Close(context.Background()))
	bindings, err = store.ListUsageBindingsForSession(context.Background(), session.ID)
	mustNoError(t, err)
	if len(bindings) != 1 {
		t.Fatalf("bindings after drain = %+v, want the queued hook recorded", bindings)
	}
}

func TestCollectorHookSessionKnown(t *testing.T) {
	store := collectorTestStore(t)
	session := collectorTestSession(t, store, domain.HarnessClaudeCode, "native-known", false)
	collector := NewCollector(store, SourceRoots{}, nil)
	mustNoError(t, collector.HookSessionKnown(context.Background(), session.ID))
	if err := collector.HookSessionKnown(context.Background(), "missing"); !errors.Is(err, ErrUsageSessionNotFound) {
		t.Fatalf("err = %v, want ErrUsageSessionNotFound", err)
	}
}

// BenchmarkRecordHookBehindBusyCollector is the before/after measurement: the
// time one hook call takes while a 200 ms pass holds the collector lock.
// Direct is what the agent used to wait for; Queued is what it waits now.
func BenchmarkRecordHookBehindBusyCollector(b *testing.B) {
	for _, mode := range []string{"Direct", "Queued"} {
		b.Run(mode, func(b *testing.B) {
			rec := &busyCollector{}
			q := NewHookQueue(context.Background(), rec, nil)
			signal := HookSignal{Event: "post-tool-use"}
			for i := 0; i < b.N; i++ {
				pass := make(chan struct{})
				rec.setPass(pass)
				go func() { time.Sleep(200 * time.Millisecond); close(pass) }()
				b.StartTimer()
				var err error
				if mode == "Queued" {
					err = q.RecordHook(context.Background(), "s1", signal)
				} else {
					err = rec.RecordHook(context.Background(), "s1", signal)
				}
				b.StopTimer()
				if err != nil {
					b.Fatal(err)
				}
				for rec.recorded() != i+1 {
					time.Sleep(time.Millisecond)
				}
			}
			_ = q.Close(context.Background())
		})
	}
}

// busyCollector records a hook only once the current "pass" has finished.
type busyCollector struct {
	mu   sync.Mutex
	pass chan struct{}
	n    int
}

func (c *busyCollector) setPass(p chan struct{}) { c.mu.Lock(); c.pass = p; c.mu.Unlock() }

func (c *busyCollector) recorded() int { c.mu.Lock(); defer c.mu.Unlock(); return c.n }

func (c *busyCollector) HookSessionKnown(context.Context, domain.SessionID) error { return nil }

func (c *busyCollector) RecordHook(context.Context, domain.SessionID, HookSignal) error {
	c.mu.Lock()
	pass := c.pass
	c.mu.Unlock()
	<-pass
	c.mu.Lock()
	c.n++
	c.mu.Unlock()
	return nil
}

func (r *recordingHooks) executed() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.order...)
}

// Break caught: a session-end still queued behind a busy collector ran after
// the session was terminated and was dropped as "session not live". The
// finalizer now records the session's queued hooks first, in order.
func TestHookQueueFinalizeRecordsQueuedHooksFirst(t *testing.T) {
	rec := newRecordingHooks(true)
	q := NewHookQueue(context.Background(), rec, nil)
	mustNoError(t, q.RecordHook(context.Background(), "s1", HookSignal{Event: "stop"}))
	mustNoError(t, q.RecordHook(context.Background(), "s1", HookSignal{Event: "session-end"}))
	mustNoError(t, q.RecordHook(context.Background(), "other", HookSignal{Event: "stop"}))

	finalized := make(chan error, 1)
	go func() { finalized <- q.FinalizeSession(context.Background(), "s1", "launch", 3) }()
	select {
	case err := <-finalized:
		t.Fatalf("finalize returned (%v) before the queued hooks were recorded", err)
	case <-time.After(50 * time.Millisecond):
	}

	close(rec.gate)
	if err := <-finalized; err != nil {
		t.Fatal(err)
	}
	order := rec.executed()
	finalizeAt := -1
	for i, entry := range order {
		if entry == "finalize" {
			finalizeAt = i
		}
	}
	if finalizeAt < 0 {
		t.Fatalf("order = %v, finalize never ran", order)
	}
	seen := map[string]bool{}
	for _, entry := range order[:finalizeAt] {
		seen[entry] = true
	}
	if !seen["hook:stop"] || !seen["hook:session-end"] {
		t.Fatalf("order = %v, want s1's stop and session-end before finalize", order)
	}
	mustNoError(t, q.Close(context.Background()))
}

func TestHookQueueFinalizeDoesNotWaitForOtherSessionsOrAnIdleLane(t *testing.T) {
	rec := newRecordingHooks(true)
	q := NewHookQueue(context.Background(), rec, nil)
	mustNoError(t, q.RecordHook(context.Background(), "busy", HookSignal{Event: "stop"}))
	done := make(chan error, 1)
	go func() { done <- q.FinalizeSession(context.Background(), "idle", "launch", 1) }()
	select {
	case err := <-done:
		mustNoError(t, err)
	case <-time.After(time.Second):
		t.Fatal("finalizing a session with nothing queued waited for another session")
	}
	close(rec.gate)
	mustNoError(t, q.Close(context.Background()))
}

func TestHookQueueFinalizeGivesUpWaitingAtItsDeadlineButStillFinalizes(t *testing.T) {
	rec := newRecordingHooks(true)
	q := NewHookQueue(context.Background(), rec, nil)
	mustNoError(t, q.RecordHook(context.Background(), "s1", HookSignal{Event: "stop"}))
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	mustNoError(t, q.FinalizeSession(ctx, "s1", "launch", 1))
	if got := rec.executed(); len(got) != 1 || got[0] != "finalize" {
		t.Fatalf("order = %v, want finalize to have run", got)
	}
	close(rec.gate)
	mustNoError(t, q.Close(context.Background()))
}

// The same scenario with the real collector: the session is terminated right
// after finalize returns, yet the queued session-end registered its transcript.
func TestHookQueueQueuedSessionEndSurvivesTermination(t *testing.T) {
	ctx := context.Background()
	store := collectorTestStore(t)
	const nativeID = "native-session-end"
	root := t.TempDir()
	transcript := filepath.Join(root, "project", nativeID+".jsonl")
	writeUsageFixture(t, transcript, `{"type":"last-prompt","sessionId":"`+nativeID+`"}`+"\n")
	session := collectorTestSession(t, store, domain.HarnessClaudeCode, nativeID, false)
	collector := NewCollector(store, SourceRoots{ClaudeProjects: root}, nil)
	q := NewHookQueue(ctx, collector, nil)

	mustNoError(t, collector.mu.Acquire(ctx, 1)) // a long reconcile pass
	mustNoError(t, q.RecordHook(ctx, session.ID, HookSignal{
		Event: "session-end", NativeSessionID: nativeID, TranscriptPath: transcript,
	}))
	finalized := make(chan error, 1)
	go func() { finalized <- q.FinalizeSession(ctx, session.ID, "", session.Revision) }()
	time.Sleep(30 * time.Millisecond)
	collector.mu.Release(1)
	mustNoError(t, <-finalized)

	// Termination follows the finalizer in the lifecycle manager.
	terminated := session
	terminated.IsTerminated = true
	mustNoError(t, store.UpdateSession(ctx, terminated))
	mustNoError(t, q.Close(ctx))

	bindings, err := store.ListUsageBindingsForSession(ctx, session.ID)
	mustNoError(t, err)
	if len(bindings) != 1 || bindings[0].NativeRootID != nativeID {
		t.Fatalf("bindings = %+v, want the session-end's native session registered", bindings)
	}
}

type capturedLogs struct {
	mu    sync.Mutex
	lines []string
}

func (c *capturedLogs) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lines = append(c.lines, string(p))
	return len(p), nil
}

func (c *capturedLogs) count(substr string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for _, line := range c.lines {
		if strings.Contains(line, substr) {
			n++
		}
	}
	return n
}

// Break caught: hooks fire on every tool call, so a collector lock that stays
// held grew a session's lane without limit.
func TestHookQueueBoundsALaneByDroppingTheOldestNonFinalizingSignals(t *testing.T) {
	rec := newRecordingHooks(true)
	rec.entered = make(chan struct{}, 64)
	logs := &capturedLogs{}
	q := NewHookQueue(context.Background(), rec, slog.New(slog.NewTextHandler(logs, nil)))
	q.laneCap = 3

	send := func(event string) { mustNoError(t, q.RecordHook(context.Background(), "s1", HookSignal{Event: event})) }
	send("e1")
	<-rec.entered // e1 is in flight; the lane behind it is empty
	for _, event := range []string{"e2", "session-end", "e3", "e4", "e5", "e6"} {
		send(event)
	}
	close(rec.gate)
	mustNoError(t, q.Close(context.Background()))

	want := []string{"e1", "session-end", "e5", "e6"}
	if got := rec.events("s1"); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("recorded %v, want %v (oldest non-finalizing dropped, session-end kept)", got, want)
	}
	if n := logs.count("usage hook queue full"); n != 1 {
		t.Fatalf("warnings = %d, want exactly 1 for one overflow", n)
	}
}

func TestHookQueueNeverDropsFinalizingSignalsEvenOverTheCap(t *testing.T) {
	rec := newRecordingHooks(true)
	rec.entered = make(chan struct{}, 64)
	q := NewHookQueue(context.Background(), rec, nil)
	q.laneCap = 2
	mustNoError(t, q.RecordHook(context.Background(), "s1", HookSignal{Event: "stop"}))
	<-rec.entered
	for _, event := range []string{"session-end", "process-exited", "session-end"} {
		mustNoError(t, q.RecordHook(context.Background(), "s1", HookSignal{Event: event}))
	}
	close(rec.gate)
	mustNoError(t, q.Close(context.Background()))
	if got := rec.events("s1"); len(got) != 4 {
		t.Fatalf("recorded %v, want all 4 (finalizing signals are never dropped)", got)
	}
}

func TestHookQueueKeepsOrderAcrossManySessionsBelowTheCap(t *testing.T) {
	rec := newRecordingHooks(false)
	q := NewHookQueue(context.Background(), rec, nil)
	const sessions, perSession = 20, 50
	for i := 0; i < perSession; i++ {
		for s := 0; s < sessions; s++ {
			mustNoError(t, q.RecordHook(context.Background(), domain.SessionID(fmt.Sprintf("s%d", s)), HookSignal{Event: fmt.Sprintf("e%03d", i)}))
		}
	}
	mustNoError(t, q.Close(context.Background()))
	for s := 0; s < sessions; s++ {
		got := rec.events(domain.SessionID(fmt.Sprintf("s%d", s)))
		if len(got) != perSession || !sort.StringsAreSorted(got) {
			t.Fatalf("session %d recorded %d signals, sorted=%v", s, len(got), sort.StringsAreSorted(got))
		}
	}
}
