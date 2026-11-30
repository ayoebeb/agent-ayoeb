package stand_test

import (
	"context"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A declared question outlives a pause that ends for any other reason than the
// owner's reply, such as another card's answer arriving while the orchestrator
// sits in waiting_input.
func TestDeclaredQuestionOutlivesAPauseEndedByAO(t *testing.T) {
	for name, tc := range map[string]struct {
		leave ports.ActivitySignal
		open  bool
	}{
		"a coordination submit": {open: true, leave: ports.ActivitySignal{
			Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
			ConversationCheckpointOrigin: domain.ConversationCheckpointOriginCoordination,
			CoordinationID:               "stand-answer:abc",
		}},
		"a tool resuming": {open: true, leave: ports.ActivitySignal{Valid: true, State: domain.ActivityActive}},
		"the owner's prompt": {open: false, leave: ports.ActivitySignal{
			Valid: true, State: domain.ActivityActive, Event: "user-prompt-submit",
		}},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			f := newFixture(t)
			notifier, waits := bindWaits(f)
			life := lifecycle.New(f.store, nil, lifecycle.WithNotificationSink(notifier))

			if _, err := waits.Declare(ctx, f.orch.ID, "Ship today?"); err != nil {
				t.Fatalf("declare: %v", err)
			}
			if err := life.ApplyActivitySignal(ctx, f.orch.ID, ports.ActivitySignal{Valid: true, State: domain.ActivityWaitingInput}); err != nil {
				t.Fatalf("pause: %v", err)
			}
			if got := openQuestions(t, f); len(got) != 2 {
				t.Fatalf("open = %q, want the declared question and the pause", got)
			}
			if err := life.ApplyActivitySignal(ctx, f.orch.ID, tc.leave); err != nil {
				t.Fatalf("leave the pause: %v", err)
			}

			want := []string{}
			if tc.open {
				want = []string{"Ship today?"}
			}
			if got := openQuestions(t, f); !slices.Equal(got, want) {
				t.Fatalf("open = %q, want %q", got, want)
			}
			card, found, err := f.store.GetStandItem(ctx, "mer", domain.StandWaitingItemID)
			if err != nil || !found || card.Answered() {
				t.Fatalf("card = %+v %v %v, want it open", card, found, err)
			}
			if linked := card.AskedBy == f.orch.ID; linked != tc.open {
				t.Fatalf("card linked = %v, want %v", linked, tc.open)
			}
		})
	}
}
