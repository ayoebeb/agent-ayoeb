package process

import (
	"context"
	"os/exec"
	"time"
)

// Command creates a non-interactive child process. On Windows it suppresses
// transient console windows for CLI tools launched by the desktop daemon.
func Command(name string, args ...string) *exec.Cmd {
	cmd := exec.Command(name, args...)
	configureHidden(cmd)
	return cmd
}

// CommandContext is Command with cancellation support.
func CommandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...) //nolint:gosec // Callers intentionally select argv; project hooks execute user-authored shell commands.
	configureHidden(cmd)
	return cmd
}

// ConfigureTreeCancellation makes a context cancellation stop the command's
// process group on Unix or its child tree on Windows. Call before Start.
// The command must be created with CommandContext.
func ConfigureTreeCancellation(cmd *exec.Cmd) {
	configureProcessGroup(cmd)
	cmd.Cancel = func() error { return killProcessTree(cmd) }
}

// boundedWaitDelay is how long Wait keeps waiting for a command's output pipes
// once its context has ended or the process has exited.
var boundedWaitDelay = 2 * time.Second

// BoundedCommandContext is CommandContext for short helper commands whose
// output is read to the end (Output, CombinedOutput, Run with a buffer). A
// context deadline only kills the process itself. A child it started keeps the
// inherited stdout/stderr pipe open, and without WaitDelay Output then waits for
// that child, so the deadline bounds nothing. With it, Wait closes the pipes
// boundedWaitDelay after the deadline and returns exec.ErrWaitDelay. Do not use
// it for commands that may legitimately outlive their own process through a
// descendant that is still writing.
func BoundedCommandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := CommandContext(ctx, name, args...)
	cmd.WaitDelay = boundedWaitDelay
	return cmd
}
