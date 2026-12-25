package acp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/processenv"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

type process struct {
	stdin     io.WriteCloser
	stdout    io.Reader
	stop      func() error
	terminate func() error
	// quickStop: the provider answered session/close or never exits on stdin
	// closing, so a persistent host signals it without the stdin grace.
	quickStop   atomic.Bool
	reconnected bool
	// startupStderr returns the end of the provider's stderr once it has ended;
	// nil when it is not kept. See withStartupStderr.
	startupStderr func() string
	gate          *gatedReader
	acpState      *persistenthost.ACPState
}

type gatedReader struct {
	inner io.Reader
	ready chan struct{}
	once  sync.Once
}

func newGatedReader(inner io.Reader, open bool) *gatedReader {
	r := &gatedReader{inner: inner, ready: make(chan struct{})}
	if open {
		r.Open()
	}
	return r
}

func (r *gatedReader) Read(dst []byte) (int, error) {
	<-r.ready
	return r.inner.Read(dst)
}

func (r *gatedReader) Open() { r.once.Do(func() { close(r.ready) }) }

const maxStartupStderr = 4 << 10

// withStartupStderr adds the provider's last stderr output to an error from a
// start it did not survive, which otherwise only says the peer disconnected.
// Call it after the process was stopped, so the output is complete.
func withStartupStderr(err error, startupStderr func() string) error {
	if err == nil || startupStderr == nil {
		return err
	}
	if output := startupStderr(); output != "" {
		return fmt.Errorf("%w; agent stderr: %s", err, output)
	}
	return err
}

type spawnFunc func(Launch, string) (*process, error)

func spawnAgent(launch Launch, workdir string) (*process, error) {
	cmd := aoprocess.Command(launch.Command, launch.Args...)
	cmd.Dir = workdir
	cmd.Env = processenv.Merge(launch.Env)
	configureProcessGroup(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("stdout pipe: %w", err)
	}
	// ACP owns stdout. Always drain stderr separately so a verbose adapter cannot
	// fill its OS pipe and deadlock the protocol; its end explains a failed start.
	stderr := &aoprocess.TailBuffer{Limit: maxStartupStderr}
	cmd.Stderr = stderr
	// A helper that inherited stderr must not hold Wait after the agent exits.
	cmd.WaitDelay = time.Second
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start %s: %w", launch.Command, err)
	}

	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	var once sync.Once
	return &process{
		stdin:         stdin,
		stdout:        stdout,
		startupStderr: stderr.String,
		stop: func() error {
			var stopErr error
			once.Do(func() {
				_ = stdin.Close()
				select {
				case err := <-done:
					stopErr = processExitError(err)
				case <-time.After(3 * time.Second):
					stopErr = killProcessTree(cmd)
					select {
					case <-done:
					case <-time.After(2 * time.Second):
						if stopErr == nil {
							stopErr = errors.New("ACP process did not exit after kill")
						}
					}
				}
			})
			return stopErr
		},
	}, nil
}

func persistentStop(gate *gatedReader, stdin io.WriteCloser) func() error {
	return func() error {
		gate.Open()
		return stdin.Close()
	}
}

func persistentTerminate(
	gate *gatedReader,
	stdin io.WriteCloser,
	quickStop *atomic.Bool,
	shutdown func(ctx context.Context, quick bool) error,
) func() error {
	var once sync.Once
	var result error
	return func() error {
		once.Do(func() {
			gate.Open()
			_ = stdin.Close()
			// The host's own shutdown can take about 6 s; on a loaded machine 5 s ran
			// out first and failed a provider switch.
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			result = shutdown(ctx, quickStop.Load())
		})
		return result
	}
}

func processExitError(err error) error {
	if err == nil || errors.Is(err, exec.ErrWaitDelay) {
		return nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		// A provider that exits during shutdown has already released its resources.
		return nil
	}
	return err
}
