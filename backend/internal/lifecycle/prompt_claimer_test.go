package lifecycle

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type fakeClaimer struct {
	own     string
	claimed []string
	// resolvedAtSettle is how many waits had been resolved when settle ran.
	resolvedAtSettle []int
	sink             *fakeNotificationSink
}

func (c *fakeClaimer) ClaimPrompt(_ domain.SessionID, prompt string) (func(context.Context), bool) {
	if prompt != c.own {
		return nil, false
	}
	c.claimed = append(c.claimed, prompt)
	return func(context.Context) {
		c.resolvedAtSettle = append(c.resolvedAtSettle, len(c.sink.resolutions))
	}, true
}

// An answer AO typed for the user from the Stand resolves only its own question:
// the submitted prompt must not close whatever the orchestrator asks by now,
// also when submitting it moves the orchestrator out of needs-input.
func TestPromptClaimer_AClaimedPromptClosesNoWaitBySession(t *testing.T) {
	const answer = "Antwoord op 'Merge?': Gedaan"
	for _, from := range []domain.ActivityState{domain.ActivityIdle, domain.ActivityWaitingInput} {
		for _, tc := range []struct {
			prompt  string
			claimed bool
		}{
			{prompt: answer, claimed: true},
			{prompt: "Something else the user typed"},
		} {
			t.Run(string(from)+"/"+tc.prompt, func(t *testing.T) {
				st := newFakeStore()
				sink := &fakeNotificationSink{}
				m := New(st, nil, WithNotificationSink(sink))
				claimer := &fakeClaimer{own: answer, sink: sink}
				m.SetPromptClaimer(claimer)
				now := time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)
				m.clock = func() time.Time { return now }
				st.sessions["mer-orchestrator-1"] = orchestratorRecord(now, from)

				if err := m.ApplyActivitySignal(ctx, "mer-orchestrator-1", ports.ActivitySignal{
					Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
					ConversationCheckpointOrigin: domain.ConversationCheckpointOriginHuman, LatestUserPrompt: tc.prompt,
				}); err != nil {
					t.Fatal(err)
				}
				closed := slices.Contains(resolutionTypes(sink.resolutions), domain.NotificationOrchestratorWaiting)
				if closed == tc.claimed {
					t.Fatalf("resolutions = %v, claimed = %v", resolutionTypes(sink.resolutions), tc.claimed)
				}
				if tc.claimed && len(claimer.resolvedAtSettle) != 1 {
					t.Fatalf("settle ran %d times, want once", len(claimer.resolvedAtSettle))
				}
			})
		}
	}
}

// A worker's message is coordination: it is never offered to the claimer.
func TestPromptClaimer_IsNotAskedAboutCoordination(t *testing.T) {
	st := newFakeStore()
	sink := &fakeNotificationSink{}
	m := New(st, nil, WithNotificationSink(sink))
	claimer := &fakeClaimer{sink: sink}
	m.SetPromptClaimer(claimer)
	now := time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	st.sessions["mer-orchestrator-1"] = orchestratorRecord(now, domain.ActivityIdle)

	if err := m.ApplyActivitySignal(ctx, "mer-orchestrator-1", ports.ActivitySignal{
		Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
		ConversationCheckpointOrigin: domain.ConversationCheckpointOriginCoordination,
	}); err != nil {
		t.Fatal(err)
	}
	if len(claimer.claimed) != 0 {
		t.Fatalf("claimed = %v", claimer.claimed)
	}
}
