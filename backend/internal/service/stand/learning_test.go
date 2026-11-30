package stand_test

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/autopilotlearn"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/notify"
	"github.com/aoagents/agent-orchestrator/backend/internal/orchestratorwait"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

// learning binds the real learning store to the fixture's Stand.
func learning(t *testing.T, f *fixture, during ...func()) (*autopilotlearn.Store, *orchestratorwait.Service) {
	t.Helper()
	store, err := autopilotlearn.Open(t.TempDir(), nil)
	if err != nil {
		t.Fatalf("open learning store: %v", err)
	}
	svc := autopilotlearn.NewService(autopilotlearn.ServiceDeps{
		Store: store, Learner: autopilotlearn.NewLearner(store, nil, nil), Clock: func() time.Time { return f.now },
		AgentText: func(context.Context, string, time.Time) string { return "Ship it?\n1. Ship (Recommended)\n2. Hold" },
	})
	f.svc.SetLearner(svc)
	f.svc.Bind(f.sessions)
	waits := orchestratorwait.New(orchestratorwait.Deps{
		Store: f.store, Notifier: notify.New(notify.Deps{Store: f.store, Publisher: notify.NewHub()}),
		Settings: waitOn{}, Cards: f.svc, Clock: func() time.Time { return f.now },
	})
	waits.SetAnswerRecorder(recorder{svc, func() {
		for _, run := range during {
			run()
		}
	}})
	return store, waits
}

// recorder runs during, then records as the learning service does.
type recorder struct {
	*autopilotlearn.Service
	during func()
}

func (r recorder) RecordAnswer(ctx context.Context, project, session, question, answer, declaration string, asked time.Time) {
	r.during()
	r.Service.RecordAnswer(ctx, project, session, question, answer, declaration, asked)
}

func declare(t *testing.T, f *fixture, waits *orchestratorwait.Service, question string) {
	t.Helper()
	if _, err := waits.Declare(context.Background(), f.orch.ID, question); err != nil {
		t.Fatal(err)
	}
}

func answers(store *autopilotlearn.Store) []string {
	out := []string{}
	for _, p := range store.Pairs() {
		out = append(out, p.Answer)
	}
	return out
}

func wantAnswers(t *testing.T, store *autopilotlearn.Store, want ...string) {
	t.Helper()
	if got := answers(store); !slices.Equal(got, want) {
		t.Fatalf("learned answers = %q, want %q", got, want)
	}
}

// Rule 1: learned exactly once, only when the answer is recorded as sent, so a
// profile update never reads a provisional one.
func TestASentAnswerIsLearnedOnce(t *testing.T) {
	f := newFixture(t)
	store, _ := learning(t, f)
	f.set(merge())
	f.sessions.onSend = func() error {
		wantAnswers(t, store)
		return nil
	}
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption, Option: 1}); err != nil {
		t.Fatal(err)
	}
	_, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption})
	wantCode(t, err, "STAND_ITEM_ANSWERED")

	wantAnswers(t, store, "Wait")
	p := store.Pairs()[0]
	if p.Project != "mer" || p.Session != string(f.orch.ID) || p.Source != autopilotlearn.SourceLive ||
		p.Question != "Merge the invoice export?" || p.Context != "CI is green." || p.Recommendation != "Merge now" ||
		!slices.Equal(p.Options, []string{"Merge now", "Wait"}) || !p.At.Equal(f.now) {
		t.Fatalf("pair = %+v", p)
	}
}

func TestNothingElseIsLearned(t *testing.T) {
	for name, act := range map[string]func(f *fixture){
		"done": func(f *fixture) {
			_, _ = f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone})
		},
		"dismiss": func(f *fixture) {
			_ = f.svc.Dismiss(context.Background(), "mer", "merge-42", f.card("merge-42").Revision)
		},
		"stale revision": func(f *fixture) {
			_, _ = f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption, Revision: "old"})
		},
		"empty text": func(f *fixture) {
			_, _ = f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerText, Text: "  "})
		},
		"refused send": func(f *fixture) {
			f.sessions.sendErr = refused()
			_, _ = f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption})
		},
		"unconfirmed send": func(f *fixture) {
			f.sessions.sendErr = errors.New("pane write: broken pipe")
			_, _ = f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption})
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			store, _ := learning(t, f)
			f.set(merge())
			act(f)
			wantAnswers(t, store)
		})
	}
}

func TestGedaanAsAChoiceIsLearned(t *testing.T) {
	f := newFixture(t)
	store, _ := learning(t, f)
	item := merge()
	item.Options = []domain.StandOption{{Label: stand.DoneAnswer}, {Label: "Nog niet"}}
	f.set(item)
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption}); err != nil {
		t.Fatal(err)
	}
	wantAnswers(t, store, stand.DoneAnswer)
}

// Rule 2: the identity is the card version the claim took. A card changed during
// the send changes nothing, and equal words on two cards are two decisions.
func TestTheClaimedCardVersionIsTheIdentity(t *testing.T) {
	f := newFixture(t)
	store, _ := learning(t, f)
	f.set(merge())
	f.sessions.onSend = func() error {
		changed := merge()
		changed.Title = "Another question?"
		f.set(changed)
		return nil
	}
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption}); err != nil {
		t.Fatal(err)
	}
	wantAnswers(t, store, "Merge now")
	if q := store.Pairs()[0].Question; q != "Merge the invoice export?" {
		t.Fatalf("question = %q, want the answered version", q)
	}

	f.sessions.onSend = nil
	for _, id := range []string{"first", "second"} {
		f.set(stand.SetInput{ID: id, Group: domain.StandGroupYou, Title: "Approve?", Detail: id,
			Options: []domain.StandOption{{Label: "Yes"}}})
		if _, err := f.answer("mer", id, stand.AnswerInput{Kind: stand.AnswerOption}); err != nil {
			t.Fatal(err)
		}
	}
	wantAnswers(t, store, "Merge now", "Yes", "Yes")
}

// Rule 3: the chat reply to a declared question has its card's identity, so the
// one recorded second changes nothing.
func TestStandAndChatAnswerToOneQuestionGiveOnePair(t *testing.T) {
	for _, standFirst := range []bool{true, false} {
		f := newFixture(t)
		store, waits := learning(t, f)
		declare(t, f, waits, "Ship it?")
		onStand := func() {
			if _, err := f.answer("mer", f.questionID(), stand.AnswerInput{Kind: stand.AnswerText, Text: "stand"}); err != nil {
				t.Fatal(err)
			}
		}
		inChat := func() { waits.UserRepliedText(context.Background(), f.orch.ID, "chat") }
		if standFirst {
			onStand()
			inChat()
			wantAnswers(t, store, "stand")
		} else {
			inChat()
			onStand()
			wantAnswers(t, store, "chat")
		}
		if p := store.Pairs()[0]; len(p.Options) != 2 || p.Recommendation != "Ship" {
			t.Fatalf("pair = %+v, want the options of the question", p)
		}
	}
}

// Rule 4: a chat reply whose card cannot be told exactly is a plain chat pair,
// never merged with another.
func TestAnUncertainChatReplyIsItsOwnPair(t *testing.T) {
	f := newFixture(t)
	store, waits := learning(t, f)
	ctx := context.Background()
	declare(t, f, waits, "Ship it?")
	waits.UserRepliedText(ctx, f.orch.ID, "not today")
	// Asked again in the same words: the card keeps its old version.
	f.now = f.now.Add(time.Hour)
	declare(t, f, waits, "Ship it?")
	waits.UserRepliedText(ctx, f.orch.ID, "yes, now")
	wantAnswers(t, store, "not today", "yes, now")

	// A regular card with the same title is another decision.
	f.set(stand.SetInput{ID: "ship", Group: domain.StandGroupYou, Title: "Ship it?"})
	if _, err := f.answer("mer", "ship", stand.AnswerInput{Kind: stand.AnswerText, Text: "card"}); err != nil {
		t.Fatal(err)
	}
	wantAnswers(t, store, "not today", "yes, now", "card")
}

// The same words withdrawn and asked again while a reply is being recorded are a
// new ask: its card keeps its own identity, and it stays open.
func TestAReaskDuringRecordingIsAnotherQuestion(t *testing.T) {
	f := newFixture(t)
	var during func()
	store, waits := learning(t, f, func() { during() })
	ctx := context.Background()
	declare(t, f, waits, "Ship it?")
	during = func() {
		if _, err := waits.Clear(ctx, f.orch.ID); err != nil {
			t.Fatal(err)
		}
		declare(t, f, waits, "Ship it?")
	}
	waits.UserRepliedText(ctx, f.orch.ID, "first")
	if got := openQuestions(t, f); !slices.Equal(got, []string{"Ship it?"}) {
		t.Fatalf("open = %q, want the new ask", got)
	}
	if _, err := f.answer("mer", f.questionID(), stand.AnswerInput{Kind: stand.AnswerText, Text: "second"}); err != nil {
		t.Fatal(err)
	}
	wantAnswers(t, store, "first", "second")
}
