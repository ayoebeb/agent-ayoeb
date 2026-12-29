package acp

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const startupStderrHelperEnv = "AO_TEST_STARTUP_STDERR"

// TestStartupStderrHelper is an agent that explains itself on stderr and exits
// instead of answering its first request.
func TestStartupStderrHelper(t *testing.T) {
	if os.Getenv(startupStderrHelperEnv) != "1" {
		return
	}
	bufio.NewScanner(os.Stdin).Scan()
	_, _ = fmt.Fprintln(os.Stderr, strings.Repeat("noise ", 2000)+"The command line is too long.")
	os.Exit(1)
}

func TestFailedStartShowsTheAgentsStderr(t *testing.T) {
	launch := Launch{
		Command: os.Args[0], Args: []string{"-test.run=^TestStartupStderrHelper$"},
		Env: map[string]string{startupStderrHelperEnv: "1"},
	}
	check := func(t *testing.T, err error) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), "The command line is too long.") {
			t.Fatalf("error = %v, want the agent's own explanation", err)
		}
		if len(err.Error()) > maxStartupStderr+500 {
			t.Fatalf("error is %d characters; the stderr in it must stay bounded", len(err.Error()))
		}
		if !isACPPeerDisconnected(err) {
			t.Fatalf("error %v no longer reads as an agent that exited", err)
		}
	}
	t.Run("persistent host", func(t *testing.T) {
		driver := New(Config{
			Harness: domain.HarnessQwen,
			Launch:  func(context.Context, LaunchConfig) (Launch, error) { return launch, nil },
		}, nil)
		_, err := driver.Start(context.Background(), ports.ChatStartConfig{
			SessionID: "startup-stderr", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
		})
		check(t, err)
	})
	t.Run("discovery", func(t *testing.T) {
		_, err := DiscoverConfigOptions(context.Background(), launch, t.TempDir(), nil)
		check(t, err)
	})
}
