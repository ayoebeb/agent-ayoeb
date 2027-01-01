package process

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"testing"
	"time"
)

const (
	boundedHelperEnv = "AO_TEST_BOUNDED_HELPER"
	// holderLife is how long the grandchild keeps the inherited pipe open.
	holderLife = 2500 * time.Millisecond
)

// TestBoundedHelperProcess is not a test: it is the child the tests below
// start. "parent" starts a grandchild that inherits its stdout and then waits to
// be killed; "holder" only keeps the inherited pipe open for a while.
func TestBoundedHelperProcess(t *testing.T) {
	switch os.Getenv(boundedHelperEnv) {
	case "parent":
		grandchild := exec.Command(os.Args[0], "-test.run=TestBoundedHelperProcess")
		grandchild.Env = append(os.Environ(), boundedHelperEnv+"=holder")
		grandchild.Stdout = os.Stdout
		if err := grandchild.Start(); err != nil {
			os.Exit(3)
		}
		time.Sleep(time.Minute)
		os.Exit(0)
	case "holder":
		time.Sleep(holderLife)
		os.Exit(0)
	}
}

func helperCommand(ctx context.Context, t *testing.T, bounded bool) *exec.Cmd {
	t.Helper()
	var cmd *exec.Cmd
	if bounded {
		cmd = BoundedCommandContext(ctx, os.Args[0], "-test.run=TestBoundedHelperProcess")
	} else {
		cmd = CommandContext(ctx, os.Args[0], "-test.run=TestBoundedHelperProcess")
	}
	cmd.Env = append(os.Environ(), boundedHelperEnv+"=parent")
	return cmd
}

// A context deadline kills the command, but a descendant that inherited the
// stdout pipe keeps Output waiting, so the deadline bounds nothing. This is the
// unbounded wait BoundedCommandContext removes.
func TestCommandContextOutputOutlivesDeadlineWhenDescendantHoldsPipe(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, _ = helperCommand(ctx, t, false).Output()
	if elapsed := time.Since(start); elapsed < holderLife-500*time.Millisecond {
		t.Fatalf("Output returned after %s, want it held until the grandchild exited (~%s): the unbounded wait did not reproduce", elapsed, holderLife)
	}
}

func TestBoundedCommandContextReturnsAtDeadlineDespiteHeldPipe(t *testing.T) {
	old := boundedWaitDelay
	boundedWaitDelay = 200 * time.Millisecond
	t.Cleanup(func() { boundedWaitDelay = old })
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := helperCommand(ctx, t, true).Output()
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("Output error = nil, want the killed command's error")
	}
	if limit := holderLife - 700*time.Millisecond; elapsed > limit {
		t.Fatalf("Output took %s, want it to return near the deadline (< %s) while the grandchild holds the pipe", elapsed, limit)
	}
	if !errors.Is(err, exec.ErrWaitDelay) {
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) {
			t.Fatalf("Output error = %v, want a kill or wait-delay error", err)
		}
	}
}
