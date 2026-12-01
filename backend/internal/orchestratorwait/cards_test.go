package orchestratorwait

import (
	"context"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type fakeCards struct {
	calls []string
	card  bool
}

func (c *fakeCards) WaitDeclared(_ context.Context, rec domain.SessionRecord, question string) error {
	c.calls = append(c.calls, "declared "+string(rec.ID)+" "+question)
	c.card = true
	return nil
}

func (c *fakeCards) WaitWithdrawn(context.Context, domain.SessionRecord) (bool, error) {
	c.calls = append(c.calls, "withdrawn")
	was := c.card
	c.card = false
	return was, nil
}

func TestCards_FollowTheQuestion(t *testing.T) {
	ctx := context.Background()
	w, cards := newWorld(), &fakeCards{}
	svc := New(Deps{Store: w, Notifier: w, Settings: w, Cards: cards})
	id := domain.SessionID("mer-orchestrator-1")

	if _, err := svc.Declare(ctx, id, "Ship it?"); err != nil {
		t.Fatalf("declare: %v", err)
	}
	// The user replying closes the notification, never the card.
	svc.UserReplied(ctx, id)
	if _, err := svc.Clear(ctx, id); err != nil {
		t.Fatalf("clear: %v", err)
	}
	want := []string{"declared mer-orchestrator-1 Ship it?", "withdrawn"}
	if !slices.Equal(cards.calls, want) {
		t.Fatalf("calls = %q, want %q", cards.calls, want)
	}
}

// With the notification switched off nothing is announced, but the Stand still
// shows the question, and clearing it reports that something was withdrawn.
func TestCards_WithNotificationsOff(t *testing.T) {
	ctx := context.Background()
	w, cards := newWorld(), &fakeCards{}
	w.enabled = false
	svc := New(Deps{Store: w, Notifier: w, Settings: w, Cards: cards})
	id := domain.SessionID("mer-orchestrator-1")

	outcome, err := svc.Declare(ctx, id, "Ship it?")
	if err != nil || outcome != OutcomeDisabled || !cards.card || len(w.rows) != 0 {
		t.Fatalf("outcome = %s, err = %v, card = %v, rows = %d", outcome, err, cards.card, len(w.rows))
	}
	cleared, err := svc.Clear(ctx, id)
	if err != nil || !cleared {
		t.Fatalf("clear = %v, %v", cleared, err)
	}
}

func TestCards_AutopilotTakesTheQuestion(t *testing.T) {
	ctx := context.Background()
	w, cards := newWorld(), &fakeCards{}
	svc := New(Deps{Store: w, Notifier: w, Settings: w, Cards: cards, Autopilot: takesEveryWait{}})

	if outcome, err := svc.Declare(ctx, "mer-orchestrator-1", "Ship it?"); err != nil || outcome != OutcomeAutopilot {
		t.Fatalf("outcome = %s, err = %v", outcome, err)
	}
	if len(cards.calls) != 0 {
		t.Fatalf("calls = %q, want no card while Autopilot decides", cards.calls)
	}
}

// A question a Stand item already holds is notified and waited on like any
// other, but gets no card; an earlier question's card goes with it.
func TestCards_WithoutCard(t *testing.T) {
	ctx := context.Background()
	w, cards := newWorld(), &fakeCards{}
	svc := New(Deps{Store: w, Notifier: w, Settings: w, Cards: cards})
	id := domain.SessionID("mer-orchestrator-1")

	outcome, err := svc.DeclareWithoutCard(ctx, id, "Ship it?")
	if err != nil || outcome != OutcomeNotified || cards.card {
		t.Fatalf("outcome = %s, err = %v, card = %v", outcome, err, cards.card)
	}
	waiting, err := svc.List(ctx)
	if err != nil || len(waiting) != 1 || waiting[0].Question != "Ship it?" {
		t.Fatalf("waiting = %+v, %v", waiting, err)
	}
	if cleared, err := svc.Clear(ctx, id); err != nil || !cleared {
		t.Fatalf("clear = %v, %v", cleared, err)
	}

	if _, err := svc.Declare(ctx, id, "Merge it?"); err != nil || !cards.card {
		t.Fatalf("declare: %v, card = %v", err, cards.card)
	}
	if _, err := svc.DeclareWithoutCard(ctx, id, "Merge it?"); err != nil || cards.card {
		t.Fatalf("declare without card: %v, card = %v", err, cards.card)
	}
	if slices.Contains(cards.calls, "declared mer-orchestrator-1 Ship it?") {
		t.Fatalf("calls = %q, want no card without one", cards.calls)
	}
}

type takesEveryWait struct{}

func (takesEveryWait) OnWaitDeclared(context.Context, domain.SessionID, string) (bool, error) {
	return true, nil
}
