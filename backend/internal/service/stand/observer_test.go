package stand_test

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/push/standalerts"
	"github.com/aoagents/agent-orchestrator/backend/internal/push/webpush"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

type observed struct {
	kind    string // "set" or "closed"
	id      string
	created bool
}

type recorder struct {
	mu     sync.Mutex
	events []observed
}

func (r *recorder) ItemSet(item domain.StandItem, created bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, observed{"set", item.ID, created})
}

func (r *recorder) ItemClosed(_ domain.ProjectID, id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, observed{"closed", id, false})
}

func (r *recorder) take() []observed {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := r.events
	r.events = nil
	return out
}

func wantEvents(t *testing.T, r *recorder, want ...observed) {
	t.Helper()
	got := r.take()
	if len(got) != len(want) {
		t.Fatalf("events %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("events %+v, want %+v", got, want)
		}
	}
}

func TestTheObserverHearsNewItemsEditsAndClosings(t *testing.T) {
	f := newFixture(t)
	rec := &recorder{}
	f.svc.SetObserver(rec)

	f.set(merge())
	wantEvents(t, rec, observed{"set", "merge-42", true})

	// Setting the same item again changes nothing and says nothing.
	f.set(merge())
	wantEvents(t, rec)

	// New words on an open item are an edit, not a new ask.
	edited := merge()
	edited.Detail = "A review asked for one change."
	f.set(edited)
	wantEvents(t, rec, observed{"set", "merge-42", false})

	// Filing it under another section is an edit too.
	filed := edited
	filed.Category = domain.StandCategoryLater
	filed.Due = "2027-02-01"
	f.set(filed)
	wantEvents(t, rec, observed{"set", "merge-42", false})

	// Answering closes it; setting it again with new words afterwards is a new ask.
	stored, _, _ := f.store.GetStandItem(context.Background(), "mer", "merge-42")
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone, Revision: stored.Revision}); err != nil {
		t.Fatal(err)
	}
	wantEvents(t, rec, observed{"closed", "merge-42", false})
	again := edited
	again.Detail = "Something else changed."
	f.set(again)
	wantEvents(t, rec, observed{"set", "merge-42", true})

	// Removing and dismissing close it.
	if removed, err := f.svc.Remove(context.Background(), f.orch.ID, "merge-42"); err != nil || !removed {
		t.Fatal(err)
	}
	wantEvents(t, rec, observed{"closed", "merge-42", false})
	f.set(merge())
	rec.take()
	stored, _, _ = f.store.GetStandItem(context.Background(), "mer", "merge-42")
	if err := f.svc.Dismiss(context.Background(), "mer", "merge-42", stored.Revision); err != nil {
		t.Fatal(err)
	}
	wantEvents(t, rec, observed{"closed", "merge-42", false})
}

func TestTheOrchestratorsQuestionCardIsObservedAndWithdrawn(t *testing.T) {
	f := newFixture(t)
	rec := &recorder{}
	f.svc.SetObserver(rec)
	if err := f.svc.WaitDeclared(context.Background(), f.orch, "Mag ik doorgaan?"); err != nil {
		t.Fatal(err)
	}
	wantEvents(t, rec, observed{"set", f.questionID(), true})
	if withdrawn, err := f.svc.WaitWithdrawn(context.Background(), f.orch); err != nil || !withdrawn {
		t.Fatal(err)
	}
	wantEvents(t, rec, observed{"closed", f.questionID(), false})
}

func TestAnAnswerClosesTheItemForNotifications(t *testing.T) {
	// The answer is claimed first; a phone must not be told about a card that is being answered.
	f := newFixture(t)
	rec := &recorder{}
	f.svc.SetObserver(rec)
	stored, _ := f.set(merge())
	rec.take()
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption, Option: 0, Revision: stored.Revision}); err != nil {
		t.Fatal(err)
	}
	wantEvents(t, rec, observed{"closed", "merge-42", false})
}

func TestWaitingCountIsWhatTheOwnerSeesAsWaiting(t *testing.T) {
	f := newFixture(t)
	for _, in := range []stand.SetInput{
		{ID: "a", Group: domain.StandGroupYou, Title: "Kies", Category: domain.StandCategoryDecide},
		{ID: "b", Group: domain.StandGroupYou, Title: "Probeer", Category: domain.StandCategoryTest},
		{ID: "c", Group: domain.StandGroupYou, Title: "Lees", Category: domain.StandCategoryInfo},
		{ID: "d", Group: domain.StandGroupYou, Title: "Later", Category: domain.StandCategoryLater, Due: "2027-02-01"},
	} {
		f.set(in)
	}
	got, err := f.svc.WaitingCount(context.Background())
	if err != nil || got != 2 {
		t.Fatalf("count %d err %v, want 2", got, err)
	}
	stored, _, _ := f.store.GetStandItem(context.Background(), "mer", "a")
	if _, err := f.answer("mer", "a", stand.AnswerInput{Kind: stand.AnswerDone, Revision: stored.Revision}); err != nil {
		t.Fatal(err)
	}
	if got, _ := f.svc.WaitingCount(context.Background()); got != 1 {
		t.Fatalf("after an answer: %d, want 1", got)
	}
}

// liveSender is a webpush deliverer that records what would be sent.
type liveSender struct {
	mu   sync.Mutex
	sent chan webpush.Notice
}

func (s *liveSender) Subscriptions() []webpush.Subscription {
	return []webpush.Subscription{{ID: "phone", Timezone: "Europe/Amsterdam", AppURL: "https://pc.example/m/"}}
}

func (s *liveSender) Deliver(_ context.Context, _ webpush.Subscription, n webpush.Notice) (webpush.Outcome, error) {
	s.sent <- n
	return webpush.Delivered, nil
}

func TestANewDecisionOnTheStandReachesThePhoneAsOneMessage(t *testing.T) {
	f := newFixture(t)
	sender := &liveSender{sent: make(chan webpush.Notice, 4)}
	engine := standalerts.New(standalerts.Config{
		Deliver: sender, Window: 20 * time.Millisecond,
		ProjectName: func(context.Context, domain.ProjectID) string { return "Mer shop" },
		Badge:       f.svc.WaitingCount,
	})
	f.svc.SetObserver(standalerts.NewStandWatcher(engine, f.store))

	f.set(stand.SetInput{ID: "pick", Group: domain.StandGroupYou, Title: "Kies een kleur", Detail: "geheim detail", Category: domain.StandCategoryDecide})
	f.set(stand.SetInput{ID: "fyi", Group: domain.StandGroupYou, Title: "Alleen ter info", Category: domain.StandCategoryInfo})

	select {
	case n := <-sender.sent:
		if n.Title != "Mer shop" || n.Body != "Kies een kleur" || n.Open != "?kaart=item&p=mer&i=pick" {
			t.Fatalf("%+v", n)
		}
		if n.Badge == nil || *n.Badge != 1 {
			t.Fatalf("badge %v, want the one decision that waits", n.Badge)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no message")
	}
	select {
	case n := <-sender.sent:
		t.Fatalf("a second message: %+v", n)
	case <-time.After(150 * time.Millisecond):
	}
}
