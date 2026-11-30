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

func (c *fakeCards) WaitDeclared(_ context.Context, rec domain.SessionRecord, question, itemID string) error {
	c.calls = append(c.calls, "declared "+string(rec.ID)+" "+question+" "+itemID)
	c.card = true
	return nil
}

func (c *fakeCards) WaitWithdrawn(context.Context, domain.SessionRecord) (bool, error) {
	c.calls = append(c.calls, "withdrawn")
	was := c.card
	c.card = false
	return was, nil
}

func (c *fakeCards) WaitClosed(_ context.Context, id domain.SessionID) {
	c.calls = append(c.calls, "closed "+string(id))
}

func (c *fakeCards) QuestionOpen(_ context.Context, _ domain.SessionID, questionID string) (bool, error) {
	return c.card && questionID == "open", nil
}

// An answer to an earlier question closes nothing.
func TestAnswerQuestion_ResolvesOnlyTheOpenOne(t *testing.T) {
	ctx := context.Background()
	w, cards := newWorld(), &fakeCards{}
	svc := New(Deps{Store: w, Notifier: w, Settings: w, Cards: cards})
	id := domain.SessionID("mer-orchestrator-1")
	if _, err := svc.Declare(ctx, id, "Ship it?"); err != nil {
		t.Fatalf("declare: %v", err)
	}
	svc.AnswerQuestion(ctx, id, "earlier", "yes")
	if len(w.open()) != 1 {
		t.Fatalf("open = %+v, want the question untouched", w.open())
	}
	svc.AnswerQuestion(ctx, id, "open", "yes")
	if len(w.open()) != 0 {
		t.Fatalf("open = %+v, want it answered", w.open())
	}
}

func TestCards_FollowTheQuestion(t *testing.T) {
	ctx := context.Background()
	w, cards := newWorld(), &fakeCards{}
	svc := New(Deps{Store: w, Notifier: w, Settings: w, Cards: cards})
	id := domain.SessionID("mer-orchestrator-1")

	if _, err := svc.DeclareAbout(ctx, id, "Ship it?", "release"); err != nil {
		t.Fatalf("declare: %v", err)
	}
	svc.UserReplied(ctx, id)
	if _, err := svc.Clear(ctx, id); err != nil {
		t.Fatalf("clear: %v", err)
	}
	want := []string{"declared mer-orchestrator-1 Ship it? release", "closed mer-orchestrator-1", "withdrawn"}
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

type takesEveryWait struct{}

func (takesEveryWait) OnWaitDeclared(context.Context, domain.SessionID, string) (bool, error) {
	return true, nil
}
