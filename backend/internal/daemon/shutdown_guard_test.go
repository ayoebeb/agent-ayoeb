package daemon

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/systeminstall"
)

// syncBuffer is a log sink safe for the guard's writer goroutine.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func testGuard(w io.Writer, hard time.Duration) (*shutdownGuard, chan int) {
	exited := make(chan int, 1)
	g := newShutdownGuard(slog.New(slog.NewTextHandler(w, &slog.HandlerOptions{Level: slog.LevelDebug})),
		shutdownLimits{Step: 100 * time.Millisecond, Hard: hard, TakeoverWait: time.Minute})
	g.exit = func(code int) { exited <- code }
	return g, exited
}

// The hard limit must cover the sum of every step cap, so a slow shutdown that
// keeps making progress is never cut short, and must end before the successor
// stops waiting for the lock, for any configured timeouts.
func TestShutdownLimitsHardLimitCoversEveryStepCapAndEndsBeforeTakeoverWait(t *testing.T) {
	for _, shutdown := range []time.Duration{0, time.Second, 10 * time.Second, 30 * time.Second, 5 * time.Minute} {
		for _, installer := range []time.Duration{0, systeminstall.DefaultShutdownTimeout(), 20 * time.Minute} {
			installer = max(shutdown, installer)
			limits := newShutdownLimits(shutdown, installer)
			if got := dataDirTakeoverWait(shutdown, installer); got != limits.TakeoverWait {
				t.Fatalf("T=%s I=%s: dataDirTakeoverWait = %s, limits say %s", shutdown, installer, got, limits.TakeoverWait)
			}
			// Every cap, written out from the named constants.
			step := limits.Step
			caps := time.Duration(waitSteps)*step + // ordinary waits and deferred cleanups
				time.Duration(ctxStages)*(step+stepGrace) + // computer use, workers, LAN
				installer + stepGrace +
				max(step, desktopQuitChatStop) + stepGrace + // chat stop on desktop quit
				usageHookDrainTimeout + stepGrace +
				localSharesCloseTimeout + stepGrace +
				telemetryCloseTimeout + stepGrace +
				time.Duration(bridgeSteps)*bridgeStepLimit
			if limits.Hard < caps+step {
				t.Fatalf("T=%s I=%s: hard limit %s is below the sum of all step caps %s plus a stage", shutdown, installer, limits.Hard, caps)
			}
			if limits.Hard+step+shutdownExitReserve > limits.TakeoverWait {
				t.Fatalf("T=%s I=%s: hard %s + drain %s + exit reserve %s passes takeover wait %s", shutdown, installer, limits.Hard, step, shutdownExitReserve, limits.TakeoverWait)
			}
			if limits.Hard >= limits.TakeoverWait {
				t.Fatalf("T=%s I=%s: hard limit %s not shorter than takeover wait %s", shutdown, installer, limits.Hard, limits.TakeoverWait)
			}
		}
	}
}

// The counts behind the limits must match the steps Run really has, or a new
// step would silently run past the hard limit.
func TestShutdownStepCountsMatchRun(t *testing.T) {
	src, err := os.ReadFile("daemon.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	if got := strings.Count(text, "limits.Step,"); got != waitSteps {
		t.Errorf("daemon.go has %d steps capped at limits.Step, waitSteps = %d", got, waitSteps)
	}
	if got := strings.Count(text, "\", cfg.ShutdownTimeout, func(ctx"); got != ctxStages {
		t.Errorf("daemon.go has %d StepCtx stages capped at cfg.ShutdownTimeout, ctxStages = %d", got, ctxStages)
	}
	if got := strings.Count(text, "bridgeStepLimit,"); got != bridgeSteps {
		t.Errorf("daemon.go has %d steps capped at bridgeStepLimit, bridgeSteps = %d", got, bridgeSteps)
	}
}

func TestShutdownGuardNormalShutdownIsQuietAndFast(t *testing.T) {
	var out syncBuffer
	g, exited := testGuard(&out, time.Second)
	g.Arm()
	start := time.Now()
	for _, name := range []string{"a", "b", "c"} {
		if !g.Step(name, time.Second, func() {}) {
			t.Fatalf("step %s reported an overrun", name)
		}
	}
	done := make(chan struct{})
	close(done)
	if !g.Wait("closed channel", time.Second, done) || !g.Wait("nil channel", time.Second, nil) {
		t.Fatal("Wait on a finished or missing channel reported an overrun")
	}
	g.Disarm()
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("normal steps took %s", elapsed)
	}
	select {
	case code := <-exited:
		t.Fatalf("guard exited with %d on a normal shutdown", code)
	case <-time.After(1200 * time.Millisecond):
	}
	if out.String() != "" || len(g.Overran()) != 0 {
		t.Fatalf("normal shutdown logged %q, overran %v", out.String(), g.Overran())
	}
}

func TestShutdownGuardStepOverrunIsLoggedByNameAndSkipped(t *testing.T) {
	var out syncBuffer
	g, _ := testGuard(&out, time.Minute)
	release := make(chan struct{})
	defer close(release)
	start := time.Now()
	if g.Step("slow step", 50*time.Millisecond, func() { <-release }) {
		t.Fatal("Step reported a step that never finishes as finished")
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("Step returned after %s, want about its 50ms limit", elapsed)
	}
	if !strings.Contains(out.String(), `step="slow step"`) || !strings.Contains(out.String(), "exceeded its limit") {
		t.Fatalf("log does not name the overrun step: %q", out.String())
	}
	if got := g.Overran(); len(got) != 1 || got[0] != "slow step" {
		t.Fatalf("Overran = %v", got)
	}
	if !g.Step("next step", time.Second, func() {}) {
		t.Fatal("shutdown did not go on after an overrun")
	}
}

func TestShutdownGuardStepCtxHonoursCalleeThatUsesItsContext(t *testing.T) {
	var out syncBuffer
	g, _ := testGuard(&out, time.Minute)
	ok := g.StepCtx("ctx step", 50*time.Millisecond, func(ctx context.Context) { <-ctx.Done() })
	if !ok {
		t.Fatalf("a callee that returns at its deadline was cut short: %q", out.String())
	}
}

func TestShutdownGuardHardLimitNamesStepAndDumpsStacks(t *testing.T) {
	var out syncBuffer
	g, exited := testGuard(&out, 150*time.Millisecond)
	g.Arm()
	release := make(chan struct{})
	defer close(release)
	go g.Step("stuck cleanup", time.Minute, hungStepForDump(release))
	select {
	case code := <-exited:
		if code != exitShutdownHung {
			t.Fatalf("exit code = %d, want %d", code, exitShutdownHung)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("guard did not end the process at its hard limit")
	}
	text := out.String()
	for _, want := range []string{"hard limit", `stuck cleanup (`, "shutdown goroutine dump", "hungStepForDump"} {
		if !strings.Contains(text, want) {
			t.Fatalf("log misses %q:\n%s", want, clip(text))
		}
	}
	if len(text) > 2*shutdownStackBytes+64<<10 {
		t.Fatalf("stack log is %d bytes, want it bounded", len(text))
	}
}

//go:noinline
func hungStepForDump(release chan struct{}) func() {
	return func() { <-release }
}

func clip(s string) string {
	if len(s) > 2000 {
		return s[:2000]
	}
	return s
}

// blockedWriter never accepts a write, like a full stderr pipe nobody reads.
type blockedWriter struct{ never chan struct{} }

func (w blockedWriter) Write([]byte) (int, error) { <-w.never; return 0, errors.New("unreachable") }

func TestShutdownGuardExitsEvenWhenTheLogBlocks(t *testing.T) {
	g, exited := testGuard(blockedWriter{never: make(chan struct{})}, 50*time.Millisecond)
	g.Arm()
	start := time.Now()
	select {
	case <-exited:
	case <-time.After(shutdownStackDumpGrace + 3*time.Second):
		t.Fatal("a blocked log write kept the process alive")
	}
	if elapsed := time.Since(start); elapsed > shutdownStackDumpGrace+time.Second {
		t.Fatalf("exit took %s with a blocked log, want about hard limit + %s", elapsed, shutdownStackDumpGrace)
	}
}

func TestShutdownGuardDisarmCancelsTheHardLimit(t *testing.T) {
	var out syncBuffer
	g, exited := testGuard(&out, 100*time.Millisecond)
	g.Arm()
	g.Disarm()
	select {
	case <-exited:
		t.Fatal("a disarmed guard ended the process")
	case <-time.After(400 * time.Millisecond):
	}
}

func TestNilShutdownGuardRunsStepsPlainly(t *testing.T) {
	var g *shutdownGuard
	ran := false
	if !g.Step("x", time.Millisecond, func() { ran = true }) || !ran {
		t.Fatal("nil guard did not run the step")
	}
	g.Arm()
	g.Disarm()
}

// The tests below run a real child process that holds the data-dir lock, the
// way a daemon does, and hangs. The child is this test binary.
const guardChildEnv = "AO_TEST_SHUTDOWN_GUARD_CHILD"

func TestShutdownGuardChildProcess(t *testing.T) {
	mode := os.Getenv(guardChildEnv)
	if mode == "" {
		t.Skip("helper process")
	}
	dir := os.Getenv(guardChildEnv + "_DIR")
	lock, err := datadirlock.Acquire(context.Background(), dir, 0)
	if err != nil {
		os.Exit(4)
	}
	defer func() { _ = lock.Release() }()
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	// The hung step must be skipped by its own limit, long before a hard limit
	// that a slow runner could otherwise race; only the hung defer needs it short.
	hard := 700 * time.Millisecond
	if mode == "hung-step" {
		hard = time.Minute
	}
	g := newShutdownGuard(log, shutdownLimits{Step: 200 * time.Millisecond, Hard: hard, TakeoverWait: 2 * time.Minute})
	defer g.Disarm()
	g.Arm()
	switch mode {
	case "hung-step":
		// A step that never finishes is skipped and shutdown ends on its own.
		g.Step("never finishing step", 200*time.Millisecond, func() { select {} })
		g.Step("later step", time.Second, func() {})
	case "hung-defer":
		// A cleanup nobody wrapped in a step: only the hard limit can end this.
		func() {
			defer func() { g.Step("running cleanup", time.Minute, func() { select {} }) }()
		}()
	}
	os.Exit(0)
}

func runGuardChild(t *testing.T, mode string) (output string, exitCode int, took time.Duration, dir string) {
	t.Helper()
	dir = t.TempDir()
	cmd := exec.Command(os.Args[0], "-test.run=^TestShutdownGuardChildProcess$")
	cmd.Env = append(os.Environ(), guardChildEnv+"="+mode, guardChildEnv+"_DIR="+dir)
	var out bytes.Buffer
	cmd.Stderr = &out
	cmd.Stdout = &out
	start := time.Now()
	if err := cmd.Start(); err != nil {
		t.Fatalf("start child: %v", err)
	}
	waited := make(chan error, 1)
	go func() { waited <- cmd.Wait() }()
	select {
	case err := <-waited:
		took = time.Since(start)
		exitCode = 0
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else if err != nil {
			t.Fatalf("wait child: %v", err)
		}
	case <-time.After(20 * time.Second):
		_ = cmd.Process.Kill()
		<-waited
		t.Fatalf("child never ended; output:\n%s", clip(out.String()))
	}
	return out.String(), exitCode, took, dir
}

func requireLockReleased(t *testing.T, dir string) {
	t.Helper()
	lock, err := datadirlock.Acquire(context.Background(), dir, time.Second)
	if err != nil {
		t.Fatalf("data dir lock still held after the child ended: %v", err)
	}
	_ = lock.Release()
}

func TestShutdownGuardChildWithHungStepEndsAndReleasesLock(t *testing.T) {
	output, code, took, dir := runGuardChild(t, "hung-step")
	if code != 0 {
		t.Fatalf("exit code = %d, want a normal exit after skipping the step; output:\n%s", code, clip(output))
	}
	if took > 5*time.Second {
		t.Fatalf("child took %s", took)
	}
	if !strings.Contains(output, `step="never finishing step"`) {
		t.Fatalf("output does not name the hung step:\n%s", clip(output))
	}
	requireLockReleased(t, dir)
}

func TestShutdownGuardChildWithHungDeferEndsAndReleasesLock(t *testing.T) {
	output, code, took, dir := runGuardChild(t, "hung-defer")
	if code != exitShutdownHung {
		t.Fatalf("exit code = %d, want %d from the hard limit; output:\n%s", code, exitShutdownHung, clip(output))
	}
	if took > 10*time.Second {
		t.Fatalf("child took %s", took)
	}
	for _, want := range []string{`running cleanup (`, "shutdown goroutine dump", "TestShutdownGuardChildProcess"} {
		if !strings.Contains(output, want) {
			t.Fatalf("output misses %q:\n%s", want, clip(output))
		}
	}
	requireLockReleased(t, dir)
}
