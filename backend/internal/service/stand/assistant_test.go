package stand_test

import (
	"strings"
	"context"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/autopilotlearn"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

type fakeAssistant struct {
	mu       sync.Mutex
	session  domain.SessionID
	answered []domain.StandItem
	notes    []string
	note     string
}

func (a *fakeAssistant) SessionID() domain.SessionID { return a.session }
func (a *fakeAssistant) AnswerNote(_ context.Context, item domain.StandItem, answer string) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.notes = append(a.notes, item.ID+":"+answer)
	return a.note
}
func (a *fakeAssistant) CardAnswered(_ context.Context, item domain.StandItem) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.answered = append(a.answered, item)
}

type recordingLearner struct{ cards []autopilotlearn.CardAnswer }

func (l *recordingLearner) RecordCard(c autopilotlearn.CardAnswer) { l.cards = append(l.cards, c) }

// The assistant has no project: its cards use a reserved project id that is not
// a projects row. This runs against the real store, so it also proves the
// migration that dropped the foreign key.
func TestAssistantCardsLiveOnTheStandWithoutAProject(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	chat := f.session("", domain.KindWorker)
	other := f.session("", domain.KindWorker)
	assistant := &fakeAssistant{session: chat.ID}
	learner := &recordingLearner{}
	f.svc.SetAssistant(assistant)
	f.svc.SetLearner(learner)

	in := stand.SetInput{
		ID: "ochtend", Group: domain.StandGroupYou, Category: domain.StandCategoryDecide, Title: "Start met de btw?",
		Options: []domain.StandOption{{Label: "Ja"}, {Label: "Nee"}},
	}
	// Another standalone session is not the assistant.
	_, _, err := f.svc.Set(ctx, other.ID, in)
	wantCode(t, err, "NOT_AN_ORCHESTRATOR")

	item, outcome, err := f.svc.Set(ctx, chat.ID, in)
	if err != nil || outcome != stand.SetCreated {
		t.Fatalf("set = %v, %v", outcome, err)
	}
	if item.ProjectID != domain.AssistantProjectID {
		t.Fatalf("project = %q, want the reserved assistant project", item.ProjectID)
	}
	items := f.items()
	var found bool
	for _, it := range items {
		if it.ID == "ochtend" {
			found = true
			if it.ProjectName != domain.AssistantDisplayName {
				t.Fatalf("project name = %q, want Assistent", it.ProjectName)
			}
		}
	}
	if !found {
		t.Fatalf("the card is not on the Stand: %v", ids(items))
	}
	if view, err := f.svc.List(ctx, stand.ListFilter{SessionID: chat.ID}); err != nil || len(view.Items) != 1 {
		t.Fatalf("the assistant reads its own cards with its session id: %v, %v", view.Items, err)
	}

	// The owner's answer goes to the assistant's chat, and the assistant hears of it.
	answered, err := f.answer(domain.AssistantProjectID, "ochtend", stand.AnswerInput{Kind: stand.AnswerOption, Option: 0})
	if err != nil {
		t.Fatal(err)
	}
	if len(f.sessions.sent) != 1 || f.sessions.sent[0].id != chat.ID {
		t.Fatalf("the answer must reach the assistant's chat: %+v", f.sessions.sent)
	}
	if len(assistant.answered) != 1 || assistant.answered[0].Answer != "Ja" || assistant.answered[0].Revision != answered.Revision {
		t.Fatalf("the assistant must be told of the answer: %+v", assistant.answered)
	}
	if len(learner.cards) != 0 {
		t.Fatal("answers to the assistant's own cards are not Autopilot training data")
	}
	if len(assistant.notes) != 1 || assistant.notes[0] != "ochtend:Ja" {
		t.Fatalf("the assistant must act before the chat is told: %v", assistant.notes)
	}

	// Removal by the assistant.
	if removed, err := f.svc.Remove(ctx, chat.ID, "ochtend"); err != nil || !removed {
		t.Fatalf("remove = %v, %v", removed, err)
	}
}

func TestAssistantCardsNeedTheAssistantToBeRunning(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	chat := f.session("", domain.KindWorker)
	f.svc.SetAssistant(&fakeAssistant{session: chat.ID})
	in := stand.SetInput{ID: "x", Group: domain.StandGroupYou, Title: "Vraag", Options: []domain.StandOption{{Label: "Ja"}}}
	if _, _, err := f.svc.Set(ctx, chat.ID, in); err != nil {
		t.Fatal(err)
	}
	f.terminate(chat)
	if _, err := f.answer(domain.AssistantProjectID, "x", stand.AnswerInput{Kind: stand.AnswerOption, Option: 0}); err == nil {
		t.Fatal("an answer cannot be delivered to an ended assistant chat")
	}
	// Without a bound assistant nobody can set such cards.
	g := newFixture(t)
	solo := g.session("", domain.KindWorker)
	_, _, err := g.svc.Set(ctx, solo.ID, in)
	wantCode(t, err, "NOT_AN_ORCHESTRATOR")
}

// The chat gets one message for an answer, and it carries what the assistant
// really did with it.
func TestTheChatsOneMessageCarriesTheRealResultOfTheAnswer(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	chat := f.session("", domain.KindWorker)
	f.svc.SetAssistant(&fakeAssistant{session: chat.ID, note: "De taak is NIET doorgegeven: geen orchestrator."})
	in := stand.SetInput{ID: "x", Group: domain.StandGroupYou, Title: "Vraag", Options: []domain.StandOption{{Label: "Ja"}}}
	if _, _, err := f.svc.Set(ctx, chat.ID, in); err != nil {
		t.Fatal(err)
	}
	if _, err := f.answer(domain.AssistantProjectID, "x", stand.AnswerInput{Kind: stand.AnswerOption, Option: 0}); err != nil {
		t.Fatal(err)
	}
	if len(f.sessions.sent) != 1 || !strings.Contains(f.sessions.sent[0].message, "NIET doorgegeven") {
		t.Fatalf("want exactly one message with the result: %+v", f.sessions.sent)
	}
}
