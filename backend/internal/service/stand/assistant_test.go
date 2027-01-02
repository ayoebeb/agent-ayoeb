package stand_test

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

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

func (f *fixture) visible(svc *stand.Service) []string {
	f.t.Helper()
	view, err := svc.List(context.Background(), stand.ListFilter{})
	if err != nil {
		f.t.Fatalf("list: %v", err)
	}
	return ids(view.Items)
}

// The assistant's cards are the owner's to read and dismiss whether or not it runs:
// switched off, stopped, without a chat, or after a daemon restart. Answering one
// needs it to run: nothing is sent, the words are plain Dutch, the card stays open.
func TestAssistantCardsStayOnTheStandWhenItIsOffStoppedOrGone(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	chat := f.session("", domain.KindWorker)
	assistant := &fakeAssistant{session: chat.ID}
	f.svc.SetAssistant(assistant)
	ask := stand.SetInput{ID: "vraag", Group: domain.StandGroupYou, Title: "Taak doorgeven?", Options: []domain.StandOption{{Label: "Ja"}, {Label: "Nee"}}}
	if _, _, err := f.svc.Set(ctx, chat.ID, ask); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetNotice(ctx, stand.SetInput{ID: "melding", Title: "Iets om te weten"}); err != nil {
		t.Fatal(err)
	}
	want := func(svc *stand.Service, state string) {
		t.Helper()
		got := strings.Join(f.visible(svc), ",")
		if !strings.Contains(got, "vraag") || !strings.Contains(got, "melding") {
			t.Fatalf("%s: the assistant's cards must stay on the Stand, got %q", state, got)
		}
	}
	want(f.svc, "running")

	// Stopped: the chat has ended.
	f.terminate(chat)
	want(f.svc, "stopped")
	// Off, without any chat.
	assistant.session = ""
	want(f.svc, "off")
	// A daemon that just started: nothing is cached yet.
	restarted := stand.New(stand.Deps{Store: f.store, Sessions: f.sessions, Clock: func() time.Time { return f.now }})
	want(restarted, "after a restart")

	for name, svc := range map[string]*stand.Service{"off": f.svc, "after a restart": restarted} {
		item, _, err := f.store.GetStandItem(ctx, domain.AssistantProjectID, "vraag")
		if err != nil {
			t.Fatal(err)
		}
		_, err = svc.Answer(ctx, domain.AssistantProjectID, "vraag", stand.AnswerInput{Revision: item.Revision, Kind: stand.AnswerOption, Option: 0})
		if err == nil || !strings.Contains(err.Error(), "De assistent staat uit") {
			t.Fatalf("%s: a yes while it is off must say in Dutch to turn it on first, got %v", name, err)
		}
		after, _, _ := f.store.GetStandItem(ctx, domain.AssistantProjectID, "vraag")
		if after.Answered() {
			t.Fatalf("%s: the card must stay open", name)
		}
	}
	if len(f.sessions.sent) != 0 || len(assistant.notes) != 0 {
		t.Fatalf("nothing may be sent or acted on while it is off: sent=%v notes=%v", f.sessions.sent, assistant.notes)
	}

	// Dismissing still works, both kinds.
	for _, id := range []string{"vraag", "melding"} {
		item, _, _ := f.store.GetStandItem(ctx, domain.AssistantProjectID, id)
		if err := restarted.Dismiss(ctx, domain.AssistantProjectID, id, item.Revision); err != nil {
			t.Fatalf("dismiss %s: %v", id, err)
		}
	}
	if got := f.visible(restarted); len(got) != 0 {
		t.Fatalf("dismissed cards must go: %v", got)
	}
}

// A notice the app itself puts on the Stand (the assistant's stop card, the mail
// sign-in card) needs no chat, is plain text only, and cannot be answered as if it
// were a chat's card.
func TestAppNoticeNeedsNoChatAndIsPlain(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	item, err := f.svc.SetNotice(ctx, stand.SetInput{
		ID: "melding", Title: "Uitgezet", Detail: "Uitleg.",
		Options: []domain.StandOption{{Label: "Ja"}}, Confirm: true, Command: "rm -rf /",
	})
	if err != nil {
		t.Fatal(err)
	}
	if item.ProjectID != domain.AssistantProjectID || len(item.Options) != 0 || item.Confirm || item.Command != "" || item.Category != domain.StandCategoryInfo {
		t.Fatalf("a notice is plain text only: %+v", item)
	}
	if _, err := f.svc.SetNotice(ctx, stand.SetInput{ID: "Bad Id", Title: "x"}); err == nil {
		t.Fatal("a bad id is refused")
	}
	if err := f.svc.RemoveNotice(ctx, "melding"); err != nil {
		t.Fatal(err)
	}
	if got := f.visible(f.svc); len(got) != 0 {
		t.Fatalf("RemoveNotice must take it off: %v", got)
	}
	// RemoveNotice only touches the app's own notices, never a chat's card.
	chat := f.session("", domain.KindWorker)
	f.svc.SetAssistant(&fakeAssistant{session: chat.ID})
	if _, _, err := f.svc.Set(ctx, chat.ID, stand.SetInput{ID: "vraag", Group: domain.StandGroupYou, Title: "Vraag"}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.RemoveNotice(ctx, "vraag"); err != nil {
		t.Fatal(err)
	}
	if got := f.visible(f.svc); len(got) != 1 {
		t.Fatalf("a chat's card is not the app's to remove: %v", got)
	}
}

type recordingSystem struct{ answers []string }

func (r *recordingSystem) SystemAnswered(_ context.Context, _ domain.StandItem, answer string) {
	r.answers = append(r.answers, answer)
}

func TestTheAppsOwnCardTakesAnAnswerWithoutAnyChat(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	handler := &recordingSystem{}
	f.svc.SetSystemAnswerer(handler)
	item, _, err := f.svc.SetSystem(ctx, stand.SystemInput{
		ID: "ochtend", Category: domain.StandCategoryInfo, Title: "Goedemorgen", Detail: "Twee dingen.",
		Options: []domain.StandOption{
			{Label: "Kassa: kies een betaalprovider", OpenProject: "kas", OpenItem: "vraag"},
			{Label: "Loop ze door", Deck: true},
			{Label: "Minder hiervan"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if item.SessionID != "system" || item.Options[0].OpenItem != "vraag" || item.Options[0].OpenProject != "kas" || !item.Options[1].Deck {
		t.Fatalf("the open and deck markers are kept: %+v", item)
	}
	// A line that opens a card sends no answer.
	if _, err := f.answer(domain.AssistantProjectID, "ochtend", stand.AnswerInput{Kind: stand.AnswerOption, Option: 0}); err == nil {
		t.Fatal("an option that opens a card is not an answer")
	}
	// Free text is not taken either.
	if _, err := f.answer(domain.AssistantProjectID, "ochtend", stand.AnswerInput{Kind: stand.AnswerText, Text: "hoi"}); err == nil {
		t.Fatal("a system card takes buttons only")
	}
	answered, err := f.answer(domain.AssistantProjectID, "ochtend", stand.AnswerInput{Kind: stand.AnswerOption, Option: 2})
	if err != nil || !answered.Answered() {
		t.Fatalf("answer: %+v %v", answered, err)
	}
	if len(handler.answers) != 1 || handler.answers[0] != "Minder hiervan" || len(f.sessions.sent) != 0 {
		t.Fatalf("the handler acts, no chat is told: %v %v", handler.answers, f.sessions.sent)
	}
}

func TestTheAppsOwnCardNeedsAHandler(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	if _, _, err := f.svc.SetSystem(ctx, stand.SystemInput{ID: "ochtend", Category: domain.StandCategoryInfo, Title: "Hoi", Options: []domain.StandOption{{Label: "Ja"}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.answer(domain.AssistantProjectID, "ochtend", stand.AnswerInput{Kind: stand.AnswerOption, Option: 0}); err == nil {
		t.Fatal("without a handler nothing can act on the answer")
	}
}
