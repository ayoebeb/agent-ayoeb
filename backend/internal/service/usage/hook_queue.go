package usage

import (
	"context"
	"errors"
	"log/slog"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// HookRecorder is the collector surface the hook queue drives.
type HookRecorder interface {
	RecordHook(ctx context.Context, sessionID domain.SessionID, signal HookSignal) error
	// HookSessionKnown reports ErrUsageSessionNotFound for an unknown session.
	// It must be cheap and must not wait on the collector's ingestion lock.
	HookSessionKnown(ctx context.Context, sessionID domain.SessionID) error
}

// hookLaneCap bounds one session's queued signals. Hooks fire on every tool
// call, so a collector lock that stays held would otherwise grow the lane
// without limit. Above the cap the oldest non-finalizing signals are dropped:
// they repeat the same session and transcript facts as the newer ones.
const hookLaneCap = 512

// sessionLifecycle is the part of the collector that the lifecycle manager
// drives when a session is launched or ends.
type sessionLifecycle interface {
	FinalizeSession(ctx context.Context, id domain.SessionID, expectedRuntimeLaunchID string, expectedSessionRevision int64) error
	ReactivateSession(ctx context.Context, id domain.SessionID, expectedRuntimeLaunchID string) error
}

// HookQueue answers a native hook as soon as the session is known and runs the
// usage bookkeeping behind it, in arrival order per session.
//
// RecordHook takes the collector's single lock, which reconcile passes hold for
// many seconds. A hook that waited for it kept the agent's tool call waiting
// (the lifecycle facts were already durable by then). The queue keeps every
// signal and its per-session order; it only stops the agent from waiting.
type HookQueue struct {
	rec     HookRecorder
	life    sessionLifecycle // nil when rec has no lifecycle surface
	logger  *slog.Logger
	laneCap int
	// ctx outlives every request and survives daemon cancellation, so a signal
	// accepted before shutdown is still recorded while Close drains.
	ctx context.Context

	mu     sync.Mutex
	lanes  map[domain.SessionID]*hookLane
	closed bool
	wg     sync.WaitGroup
}

type hookLane struct {
	pending   []HookSignal
	enqueued  uint64 // signals ever accepted into the lane
	processed uint64 // signals recorded or dropped
	waiters   []hookFlushWaiter
	warned    bool
}

type hookFlushWaiter struct {
	upTo uint64
	done chan struct{}
}

// release wakes the flushes whose signals are all processed. Caller holds q.mu.
func (l *hookLane) release() {
	kept := l.waiters[:0]
	for _, w := range l.waiters {
		if l.processed >= w.upTo {
			close(w.done)
			continue
		}
		kept = append(kept, w)
	}
	l.waiters = kept
}

// NewHookQueue returns a queue over rec. logger may be nil.
func NewHookQueue(ctx context.Context, rec HookRecorder, logger *slog.Logger) *HookQueue {
	if logger == nil {
		logger = slog.Default()
	}
	life, _ := rec.(sessionLifecycle)
	return &HookQueue{
		rec:     rec,
		life:    life,
		laneCap: hookLaneCap,
		logger:  logger,
		ctx:     context.WithoutCancel(ctx),
		lanes:   make(map[domain.SessionID]*hookLane),
	}
}

// RecordHook validates that the session exists, queues the signal behind the
// session's earlier signals and returns. After Close it records synchronously,
// so a late hook is never dropped.
func (q *HookQueue) RecordHook(ctx context.Context, id domain.SessionID, signal HookSignal) error {
	if err := q.rec.HookSessionKnown(ctx, id); err != nil {
		return err
	}
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return q.rec.RecordHook(ctx, id, signal)
	}
	lane, running := q.lanes[id]
	if !running {
		lane = &hookLane{}
		q.lanes[id] = lane
		q.wg.Add(1)
	}
	lane.pending = append(lane.pending, signal)
	lane.enqueued++
	if len(lane.pending) > q.laneCap {
		q.dropOldestLocked(id, lane)
	}
	q.mu.Unlock()
	if !running {
		go q.drain(id, lane)
	}
	return nil
}

// dropOldestLocked makes room by dropping the oldest signal that is not a
// finalizing one (those carry the last transcript facts and are never dropped).
func (q *HookQueue) dropOldestLocked(id domain.SessionID, lane *hookLane) {
	for i, pending := range lane.pending {
		if finalizingEvent(pending.Event) {
			continue
		}
		lane.pending = append(lane.pending[:i], lane.pending[i+1:]...)
		lane.processed++
		lane.release()
		if !lane.warned {
			lane.warned = true
			q.logger.Warn("usage hook queue full; dropping the oldest queued signals of this session",
				"session", id, "cap", q.laneCap)
		}
		return
	}
}

// Flush returns once every signal accepted for the session before the call has
// been recorded (or dropped by the lane cap), or ctx ends.
func (q *HookQueue) Flush(ctx context.Context, id domain.SessionID) error {
	q.mu.Lock()
	lane, ok := q.lanes[id]
	if !ok || lane.processed >= lane.enqueued {
		q.mu.Unlock()
		return nil
	}
	done := make(chan struct{})
	lane.waiters = append(lane.waiters, hookFlushWaiter{upTo: lane.enqueued, done: done})
	q.mu.Unlock()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// FinalizeSession records the session's queued hooks first, then finalizes. A
// queued stop or session-end must run before the session is terminated, or it
// would be dropped as "session not live" and its transcript never registered.
// The finalizer already waits for the collector lock, so this adds no new wait
// to the termination path.
func (q *HookQueue) FinalizeSession(ctx context.Context, id domain.SessionID, expectedRuntimeLaunchID string, expectedSessionRevision int64) error {
	if q.life == nil {
		return errors.New("usage hook queue: collector has no session lifecycle")
	}
	if err := q.Flush(ctx, id); err != nil {
		q.logger.Warn("usage hook queue: flush before finalize did not finish", "session", id, "err", err)
	}
	return q.life.FinalizeSession(ctx, id, expectedRuntimeLaunchID, expectedSessionRevision)
}

// ReactivateSession passes through: it runs inside the activity request, which
// must not wait for queued signals.
func (q *HookQueue) ReactivateSession(ctx context.Context, id domain.SessionID, expectedRuntimeLaunchID string) error {
	if q.life == nil {
		return errors.New("usage hook queue: collector has no session lifecycle")
	}
	return q.life.ReactivateSession(ctx, id, expectedRuntimeLaunchID)
}

func (q *HookQueue) drain(id domain.SessionID, lane *hookLane) {
	defer q.wg.Done()
	finished := false
	for {
		q.mu.Lock()
		if finished {
			lane.processed++
			lane.release()
			if lane.warned && len(lane.pending) <= q.laneCap/2 {
				lane.warned = false
			}
		}
		if len(lane.pending) == 0 {
			delete(q.lanes, id)
			q.mu.Unlock()
			return
		}
		signal := lane.pending[0]
		lane.pending[0] = HookSignal{}
		lane.pending = lane.pending[1:]
		q.mu.Unlock()
		if err := q.rec.RecordHook(q.ctx, id, signal); err != nil {
			level := slog.LevelWarn
			if errors.Is(err, ErrUsageSessionNotFound) {
				level = slog.LevelDebug
			}
			q.logger.Log(q.ctx, level, "usage hook processing failed",
				"session", id, "event", signal.Event, "err", err)
		}
		finished = true
	}
}

// Close stops queueing and waits for accepted signals to finish or ctx to end.
func (q *HookQueue) Close(ctx context.Context) error {
	q.mu.Lock()
	q.closed = true
	q.mu.Unlock()
	done := make(chan struct{})
	go func() {
		q.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
