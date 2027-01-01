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

// HookQueue answers a native hook as soon as the session is known and runs the
// usage bookkeeping behind it, in arrival order per session.
//
// RecordHook takes the collector's single lock, which reconcile passes hold for
// many seconds. A hook that waited for it kept the agent's tool call waiting
// (the lifecycle facts were already durable by then). The queue keeps every
// signal and its per-session order; it only stops the agent from waiting.
type HookQueue struct {
	rec    HookRecorder
	logger *slog.Logger
	// ctx outlives every request and survives daemon cancellation, so a signal
	// accepted before shutdown is still recorded while Close drains.
	ctx context.Context

	mu     sync.Mutex
	lanes  map[domain.SessionID]*hookLane
	closed bool
	wg     sync.WaitGroup
}

type hookLane struct {
	pending []HookSignal
}

// NewHookQueue returns a queue over rec. logger may be nil.
func NewHookQueue(ctx context.Context, rec HookRecorder, logger *slog.Logger) *HookQueue {
	if logger == nil {
		logger = slog.Default()
	}
	return &HookQueue{
		rec:    rec,
		logger: logger,
		ctx:    context.WithoutCancel(ctx),
		lanes:  make(map[domain.SessionID]*hookLane),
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
	q.mu.Unlock()
	if !running {
		go q.drain(id, lane)
	}
	return nil
}

func (q *HookQueue) drain(id domain.SessionID, lane *hookLane) {
	defer q.wg.Done()
	for {
		q.mu.Lock()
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
