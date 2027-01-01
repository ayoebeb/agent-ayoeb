package agent

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// errBox gives atomic.Value one concrete type for every error.
type errBox struct{ err error }

// backoffRig is one agent whose installation check fails the way a CLI that
// hangs at start-up does, driven by a fake clock.
type backoffRig struct {
	t           *testing.T
	now         time.Time
	agent       *readinessTestAgent
	coordinator *readinessCoordinator
	stampCalls  atomic.Int32
	stamp       atomic.Value // string
	failWith    atomic.Value // errBox
}

func newBackoffRigWith(t *testing.T, delays []time.Duration) *backoffRig {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	r := &backoffRig{t: t, now: time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)}
	r.stamp.Store("gemini|100|1")
	r.failWith.Store(errBox{context.DeadlineExceeded})
	r.agent = &readinessTestAgent{
		resolve: func(context.Context) (string, error) { return "", r.failWith.Load().(errBox).err },
		auth:    func(context.Context) (ports.AgentAuthStatus, error) { return ports.AgentAuthStatusUnknown, nil },
	}
	harness := func() []agentregistry.HarnessAgent {
		return []agentregistry.HarnessAgent{readinessHarness("gemini", "Gemini", r.agent)}
	}
	r.coordinator = newReadinessCoordinator(readinessCoordinatorConfig{
		Agents:      harness(),
		Factory:     harness,
		Context:     ctx,
		Now:         func() time.Time { return r.now },
		RetryDelays: delays,
		BinaryStamp: func(context.Context, agentregistry.HarnessAgent) string {
			r.stampCalls.Add(1)
			return r.stamp.Load().(string)
		},
	})
	return r
}

func (r *backoffRig) display() {
	r.t.Helper()
	if _, err := r.coordinator.Ensure(context.Background(), []string{"gemini"}, domain.AgentReadinessPurposeDisplay); err != nil {
		r.t.Fatal(err)
	}
}

func (r *backoffRig) launch() {
	r.t.Helper()
	if _, err := r.coordinator.Ensure(context.Background(), []string{"gemini"}, domain.AgentReadinessPurposeLaunch); err != nil {
		r.t.Fatal(err)
	}
}

// checksOver runs a day of one display request a minute, as an open window
// does, and returns how many installation checks actually ran.
func (r *backoffRig) checksOver(d time.Duration) int {
	for elapsed := time.Duration(0); elapsed <= d; elapsed += time.Minute {
		r.display()
		r.now = r.now.Add(time.Minute)
	}
	return int(r.agent.resolveCalls.Load())
}

// The old ladder ended at 5 minutes, so a CLI that never answers was started
// 288 times a day. The new one backs off to 6 hours.
func TestReadinessBackoffCutsChecksOfAnAgentThatKeepsTimingOut(t *testing.T) {
	t.Parallel()
	before := newBackoffRigWith(t, []time.Duration{15 * time.Second, time.Minute, 5 * time.Minute}).checksOver(24 * time.Hour)
	after := newBackoffRigWith(t, nil).checksOver(24 * time.Hour)
	// Checks at minutes 0, 1, 2, 7, 22, 82, 442, 802, 1162.
	if after != 9 {
		t.Fatalf("checks a day with the default ladder = %d, want 9", after)
	}
	if before < 280 {
		t.Fatalf("checks a day with the old 5 minute cap = %d, want about 288", before)
	}
	t.Logf("checks in 24 h: before %d, after %d", before, after)
}

func TestReadinessBackoffLaunchNeverWaitsForTheLadder(t *testing.T) {
	t.Parallel()
	r := newBackoffRigWith(t, nil)
	r.checksOver(3 * time.Hour) // deep into the ladder: the next display check is hours away
	before := r.agent.resolveCalls.Load()
	r.display()
	if r.agent.resolveCalls.Load() != before {
		t.Fatal("a display request ran a check inside the wait")
	}
	r.launch()
	if r.agent.resolveCalls.Load() != before+1 {
		t.Fatal("a launch was held back by an older wait")
	}
}

func TestReadinessBackoffRestartsWhenTheFailureChanges(t *testing.T) {
	t.Parallel()
	r := newBackoffRigWith(t, nil)
	r.checksOver(30 * time.Minute) // timeouts: now waiting 1 hour
	r.failWith.Store(errBox{errors.New("exec format error")})
	r.now = r.now.Add(2 * time.Hour)
	r.display() // the wait is over; this time it fails differently
	r.coordinator.mu.Lock()
	wait := r.coordinator.entries["gemini"].nextRetryAt.Sub(r.now)
	r.coordinator.mu.Unlock()
	if wait != 15*time.Second {
		t.Fatalf("wait after a different failure = %s, want the first step, 15s", wait)
	}
}

func TestReadinessBackoffStartsAgainAfterARealChange(t *testing.T) {
	t.Parallel()
	for name, change := range map[string]func(*backoffRig){
		"installed or updated by Ayo": func(r *backoffRig) { r.coordinator.Invalidate("gemini", readinessInvalidateInstallation) },
		"forced refresh": func(r *backoffRig) {
			_, _ = r.coordinator.Force(context.Background(), []string{"gemini"}, domain.AgentReadinessPurposeDisplay)
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			r := newBackoffRigWith(t, nil)
			r.checksOver(3 * time.Hour)
			before := r.agent.resolveCalls.Load()
			change(r) // a forced refresh checks at once; the others leave it to the next request
			r.display()
			if r.agent.resolveCalls.Load() != before+1 {
				t.Fatalf("checks after the change = %d, want %d", r.agent.resolveCalls.Load(), before+1)
			}
			r.coordinator.mu.Lock()
			wait := r.coordinator.entries["gemini"].nextRetryAt.Sub(r.now)
			r.coordinator.mu.Unlock()
			if wait != 15*time.Second {
				t.Fatalf("wait after the change = %s, want the first step, 15s", wait)
			}
		})
	}
}

func TestReadinessBackoffChecksAgainWhenTheBinaryChanges(t *testing.T) {
	t.Parallel()
	r := newBackoffRigWith(t, nil)
	r.checksOver(3 * time.Hour)
	before := r.agent.resolveCalls.Load()

	// Unchanged binary: waiting, and the look at the disk is limited to one per 30 s.
	stamps := r.stampCalls.Load()
	for range 10 {
		r.display()
	}
	if r.agent.resolveCalls.Load() != before {
		t.Fatal("an unchanged binary ran a check inside the wait")
	}
	if got := r.stampCalls.Load() - stamps; got > 1 {
		t.Fatalf("binary looked at %d times in one instant, want at most 1", got)
	}

	// The user replaces the CLI outside Ayo.
	r.stamp.Store("gemini|200|2")
	r.now = r.now.Add(binaryStampRecheckInterval)
	r.display()
	if r.agent.resolveCalls.Load() != before+1 {
		t.Fatalf("checks after the binary changed = %d, want %d", r.agent.resolveCalls.Load(), before+1)
	}
}

func TestReadinessBackoffIgnoresAnAdapterThatCannotStampItsBinary(t *testing.T) {
	t.Parallel()
	r := newBackoffRigWith(t, nil)
	r.coordinator.binaryStamp = func(context.Context, agentregistry.HarnessAgent) string { return "" }
	r.checksOver(3 * time.Hour)
	before := r.agent.resolveCalls.Load()
	r.now = r.now.Add(time.Minute)
	r.display()
	if r.agent.resolveCalls.Load() != before {
		t.Fatal("a binary that cannot be stamped ended the wait")
	}
}
