package daemon

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"
)

// A daemon that is told to shut down must end, or its successor cannot take
// the data-dir lock. The shutdown guard gives Run two bounds:
//
//   - every wait on the way out is a named step with its own limit. A step that
//     overruns is logged by name and shutdown goes on without it;
//   - the whole shutdown, deferred cleanups included, has a hard limit. When it
//     passes, the guard logs the step that hangs and all goroutine stacks, then
//     ends the process so the OS releases the lock.
//
// All limits derive from the two configured timeouts in newShutdownLimits, and
// the lock wait in lockDataDir is derived from the same numbers.

const (
	// exitShutdownHung is the exit code of a daemon ended by its own hard limit.
	exitShutdownHung = 70

	// stepGrace is added to a step that already runs under a context deadline, so
	// the context wins when the callee honours it and the step limit only fires
	// when it does not.
	stepGrace = 2 * time.Second

	// shutdownStackDumpGrace is how long the forced exit waits for the log
	// writes. A blocked log pipe must not keep the process alive.
	shutdownStackDumpGrace = 3 * time.Second

	// shutdownExitReserve is the time between the hard limit and the takeover
	// wait of the next daemon: the stack dump grace plus margin for the exit.
	shutdownExitReserve = shutdownStackDumpGrace + 3*time.Second

	// shutdownStackBytes bounds the goroutine dump in the log.
	shutdownStackBytes = 256 << 10
	// shutdownStackBlockBytes bounds one goroutine's stack in the log.
	shutdownStackBlockBytes = 6 << 10

	defaultShutdownStep = 10 * time.Second
)

// shutdownLimits holds every shutdown timing derived from the configured
// timeouts, so the hard limit and the takeover wait cannot drift apart.
type shutdownLimits struct {
	// Step bounds a wait that had no limit of its own.
	Step time.Duration
	// Hard is measured from the moment shutdown starts (the HTTP listener is
	// drained). It covers the capped stages, installer cleanup and Run's defers.
	Hard time.Duration
	// TakeoverWait is how long a new daemon waits for the data-dir lock.
	TakeoverWait time.Duration
}

// newShutdownLimits derives the limits. Capped shutdown takes at most one HTTP
// drain (T), six stages capped at T, the harness installer (I) and 18s of fixed
// caps. TakeoverWait is that plus one stage of margin, counted from the moment
// the old daemon's /healthz goes dark, which is when the drain starts. Hard
// starts after the drain, so it is TakeoverWait minus one drain and the exit
// reserve: a hung daemon is gone before its successor stops waiting.
func newShutdownLimits(shutdownTimeout, installerShutdownTimeout time.Duration) shutdownLimits {
	step := shutdownTimeout
	if step <= 0 {
		step = defaultShutdownStep
	}
	takeover := 8*step + max(step, installerShutdownTimeout) + 18*time.Second
	return shutdownLimits{
		Step:         step,
		Hard:         takeover - step - shutdownExitReserve,
		TakeoverWait: takeover,
	}
}

// dataDirTakeoverWait is how long a new daemon waits for the data-dir lock
// held by a predecessor that is still shutting down.
func dataDirTakeoverWait(shutdownTimeout, installerShutdownTimeout time.Duration) time.Duration {
	return newShutdownLimits(shutdownTimeout, installerShutdownTimeout).TakeoverWait
}

// shutdownGuard enforces the limits. The zero value is not usable; a nil
// *shutdownGuard runs steps unbounded and never exits, for tests and callers
// without a guard.
type shutdownGuard struct {
	log    *slog.Logger
	limits shutdownLimits
	exit   func(int)

	mu      sync.Mutex
	armed   time.Time
	timer   *time.Timer
	current []stepRun // steps running now, oldest first
	overran []string  // steps that overran and may still be running
	fired   bool
}

type stepRun struct {
	name  string
	start time.Time
}

func newShutdownGuard(log *slog.Logger, limits shutdownLimits) *shutdownGuard {
	return &shutdownGuard{log: log, limits: limits, exit: os.Exit}
}

// Arm starts the hard limit. Call it when shutdown starts. Idempotent.
func (g *shutdownGuard) Arm() {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.timer != nil || g.fired {
		return
	}
	g.armed = time.Now()
	g.timer = time.AfterFunc(g.limits.Hard, g.fire)
}

// Disarm stops the hard limit. Register it with the first defer of Run so it
// runs after every other cleanup. Idempotent.
func (g *shutdownGuard) Disarm() {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.timer != nil {
		g.timer.Stop()
	}
}

// Step runs fn as a named step and waits at most limit for it. It reports
// whether fn finished. An overrun is logged and the caller goes on; fn keeps
// running in its goroutine, so its work can still be half done. Every step is
// safe to leave behind because the daemon context is cancelled before shutdown
// starts: a step that wakes up later fails its own operations, it does not
// start new work.
func (g *shutdownGuard) Step(name string, limit time.Duration, fn func()) bool {
	if g == nil {
		fn()
		return true
	}
	if limit <= 0 {
		limit = g.limits.Step
	}
	run := stepRun{name: name, start: time.Now()}
	g.mu.Lock()
	g.current = append(g.current, run)
	g.mu.Unlock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	timer := time.NewTimer(limit)
	defer timer.Stop()
	finished := true
	select {
	case <-done:
	case <-timer.C:
		finished = false
	}
	g.mu.Lock()
	for i := len(g.current) - 1; i >= 0; i-- {
		if g.current[i] == run {
			g.current = append(g.current[:i], g.current[i+1:]...)
			break
		}
	}
	if !finished {
		g.overran = append(g.overran, name)
	}
	g.mu.Unlock()
	if !finished {
		g.log.Error("shutdown step exceeded its limit; continuing without it", "step", name, "limit", limit.String())
	}
	return finished
}

// StepCtx runs fn with a context that expires after timeout. The step limit is
// timeout plus stepGrace, so a callee that honours its context is never cut
// short and one that ignores it is.
func (g *shutdownGuard) StepCtx(name string, timeout time.Duration, fn func(context.Context)) bool {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return g.Step(name, timeout+stepGrace, func() { fn(ctx) })
}

// Wait waits for ch as a step. A nil channel is nothing to wait for.
func (g *shutdownGuard) Wait(name string, limit time.Duration, ch <-chan struct{}) bool {
	if ch == nil {
		return true
	}
	return g.Step(name, limit, func() { <-ch })
}

// Overran lists the steps that overran and may still be running.
func (g *shutdownGuard) Overran() []string {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]string(nil), g.overran...)
}

// ForceExit ends the process now, with the same report as the hard limit. Use
// it where going on is unsafe, such as releasing the data-dir lock while the
// store may still be open.
func (g *shutdownGuard) ForceExit(reason string) {
	if g == nil {
		return
	}
	g.exitNow(reason)
}

func (g *shutdownGuard) fire() {
	g.exitNow("shutdown exceeded its hard limit")
}

func (g *shutdownGuard) exitNow(reason string) {
	g.mu.Lock()
	if g.fired {
		g.mu.Unlock()
		return
	}
	g.fired = true
	now := time.Now()
	running := make([]string, 0, len(g.current))
	for _, run := range g.current {
		running = append(running, fmt.Sprintf("%s (%s)", run.name, now.Sub(run.start).Round(time.Millisecond)))
	}
	overran := append([]string(nil), g.overran...)
	var total time.Duration
	if !g.armed.IsZero() {
		total = now.Sub(g.armed)
	}
	g.mu.Unlock()

	// The log writes run in their own goroutine: a blocked log pipe must not keep
	// the process, and with it the data-dir lock, alive.
	written := make(chan struct{})
	go func() {
		defer close(written)
		g.log.Error(reason+"; ending the process so the data dir lock is released",
			"hard_limit", g.limits.Hard.String(),
			"elapsed", total.Round(time.Millisecond).String(),
			"running_steps", strings.Join(running, ", "),
			"overran_steps", strings.Join(overran, ", "),
			"exit_code", exitShutdownHung)
		logGoroutineStacks(g.log)
	}()
	select {
	case <-written:
	case <-time.After(shutdownStackDumpGrace):
	}
	g.exit(exitShutdownHung)
}

// logGoroutineStacks logs every goroutine's stack, one record per goroutine so
// daemon.log stays greppable, bounded in total size. Stacks print function
// names, file positions and argument words, never environment or string
// contents.
func logGoroutineStacks(log *slog.Logger) {
	buf := make([]byte, shutdownStackBytes)
	n := runtime.Stack(buf, true)
	truncated := n == len(buf)
	blocks := strings.Split(strings.TrimSpace(string(buf[:n])), "\n\n")
	log.Error("shutdown goroutine dump", "goroutines", len(blocks), "bytes", n, "truncated", truncated)
	for i, block := range blocks {
		if len(block) > shutdownStackBlockBytes {
			block = block[:shutdownStackBlockBytes] + " ...(cut)"
		}
		log.Error("shutdown goroutine", "n", i+1, "stack", strings.ReplaceAll(block, "\n", " | "))
	}
}
