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
func learning(t *testing.T, f *fixture) (*autopilotlearn.Store, *autopilotlearn.Service) {
	t.Helper()
	store, err := autopilotlearn.Open(t.TempDir(), nil)
	if err != nil {
		t.Fatalf("open learning store: %v", err)
	}
	svc := autopilotlearn.NewService(autopilotlearn.ServiceDeps{
		Store: store, Learner: autopilotlearn.NewLearner(store, nil, nil),
		Background: func(run func()) { run() }, Clock: func() time.Time { return f.now },
		AgentText: func(context.Context, string, time.Time) string { return "Ship it?\n1. Ship (Recommended)\n2. Hold" },
	})
	f.svc.SetLearner(svc)
	f.svc.Bind(f.sessions)
	return store, svc
}

func TestAnsweredCardIsLearnedOnce(t *testing.T) {
	f := newFixture(t)
	store, _ := learning(t, f)
	f.set(merge())
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption, Option: 1}); err != nil {
		t.Fatal(err)
	}
	_, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption})
	wantCode(t, err, "STAND_ITEM_ANSWERED")

	pairs := store.Pairs()
	if len(pairs) != 1 {
		t.Fatalf("pairs = %+v, want one", pairs)
	}
	p := pairs[0]
	if p.Project != "mer" || p.Session != string(f.orch.ID) || p.Source != autopilotlearn.SourceLive ||
		p.Question != "Merge the invoice export?" || p.Context != "CI is green." || p.Answer != "Wait" ||
		p.Recommendation != "Merge now" || !slices.Equal(p.Options, []string{"Merge now", "Wait"}) || !p.At.Equal(f.now) {
		t.Fatalf("pair = %+v", p)
	}
}

func TestNothingIsLearnedWithoutADecision(t *testing.T) {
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
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			store, _ := learning(t, f)
			f.set(merge())
			act(f)
			if pairs := store.Pairs(); len(pairs) != 0 {
				t.Fatalf("pairs = %+v, want none", pairs)
			}
		})
	}
}

func TestUnconfirmedAnswerIsStillADecision(t *testing.T) {
	f := newFixture(t)
	store, _ := learning(t, f)
	f.set(merge())
	f.sessions.sendErr = errors.New("pane write: broken pipe")
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerText, Text: "tomorrow"}); err != nil {
		t.Fatal(err)
	}
	if pairs := store.Pairs(); len(pairs) != 1 || pairs[0].Answer != "tomorrow" {
		t.Fatalf("pairs = %+v", pairs)
	}
}

// declaring is the real wait service, telling svc what is asked and answered.
func declaring(f *fixture, svc *autopilotlearn.Service) *orchestratorwait.Service {
	waits := orchestratorwait.New(orchestratorwait.Deps{
		Store: f.store, Notifier: notify.New(notify.Deps{Store: f.store, Publisher: notify.NewHub()}),
		Settings: waitOn{}, Cards: f.svc, Clock: func() time.Time { return f.now },
	})
	waits.SetAnswerRecorder(svc)
	return waits
}

// One declared question answered on the Stand and in the chat is one decision,
// whichever comes first; asked again, it is a new one.
func TestStandAndChatAnswerToOneQuestionGiveOnePair(t *testing.T) {
	for _, standFirst := range []bool{true, false} {
		f := newFixture(t)
		store, svc := learning(t, f)
		ctx := context.Background()
		waits := declaring(f, svc)
		if _, err := waits.Declare(ctx, f.orch.ID, "Ship it?"); err != nil {
			t.Fatal(err)
		}
		onStand := func() {
			if _, err := f.answer("mer", f.questionID(), stand.AnswerInput{Kind: stand.AnswerText, Text: "Ship"}); err != nil {
				t.Fatal(err)
			}
		}
		inChat := func() { waits.UserRepliedText(ctx, f.orch.ID, "yes, ship it") }
		if standFirst {
			onStand()
			inChat()
		} else {
			inChat()
			onStand()
		}
		pairs := store.Pairs()
		if len(pairs) != 1 {
			t.Fatalf("standFirst = %v: pairs = %+v, want one", standFirst, pairs)
		}
		if len(pairs[0].Options) != 2 || pairs[0].Recommendation != "Ship" {
			t.Fatalf("pair = %+v, want the options of the question", pairs[0])
		}

		f.now = f.now.Add(time.Hour)
		if _, err := waits.Declare(ctx, f.orch.ID, "Ship it?"); err != nil {
			t.Fatal(err)
		}
		waits.UserRepliedText(ctx, f.orch.ID, "no, hold it")
		if got := len(store.Pairs()); got != 2 {
			t.Fatalf("standFirst = %v: pairs after asking again = %d, want 2", standFirst, got)
		}
	}
}

func TestGedaanAsAChoiceOrTypedReplyIsLearned(t *testing.T) {
	for name, in := range map[string]stand.AnswerInput{
		"option": {Kind: stand.AnswerOption},
		"typed":  {Kind: stand.AnswerText, Text: stand.DoneAnswer},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			store, _ := learning(t, f)
			item := merge()
			item.Options = []domain.StandOption{{Label: stand.DoneAnswer}, {Label: "Nog niet"}}
			f.set(item)
			if _, err := f.answer("mer", "merge-42", in); err != nil {
				t.Fatal(err)
			}
			if pairs := store.Pairs(); len(pairs) != 1 || pairs[0].Answer != stand.DoneAnswer {
				t.Fatalf("pairs = %+v", pairs)
			}
		})
	}
}

// A regular card with the same title as an open question is another decision.
func TestARegularCardNeverHidesTheChatReply(t *testing.T) {
	f := newFixture(t)
	store, svc := learning(t, f)
	waits := declaring(f, svc)
	ctx := context.Background()
	if _, err := waits.Declare(ctx, f.orch.ID, "Ship it?"); err != nil {
		t.Fatal(err)
	}
	f.set(stand.SetInput{ID: "ship", Group: domain.StandGroupYou, Title: "Ship it?"})
	if _, err := f.answer("mer", "ship", stand.AnswerInput{Kind: stand.AnswerText, Text: "card says wait"}); err != nil {
		t.Fatal(err)
	}
	waits.UserRepliedText(ctx, f.orch.ID, "chat says ship")
	if pairs := store.Pairs(); len(pairs) != 2 {
		t.Fatalf("pairs = %+v, want both", pairs)
	}
}

// The capture jobs may finish in any order: the answer given first is kept, and
// the learner sees nothing before it is known.
func TestFirstAnswerWinsWhenCaptureRunsInReverse(t *testing.T) {
	for _, standFirst := range []bool{true, false} {
		f := newFixture(t)
		store, err := autopilotlearn.Open(t.TempDir(), nil)
		if err != nil {
			t.Fatal(err)
		}
		var queued []func()
		svc := autopilotlearn.NewService(autopilotlearn.ServiceDeps{
			Store: store, Learner: autopilotlearn.NewLearner(store, nil, nil),
			Background: func(run func()) { queued = append(queued, run) }, Clock: func() time.Time { return f.now },
		})
		f.svc.SetLearner(svc)
		f.svc.Bind(f.sessions)
		waits := declaring(f, svc)
		ctx := context.Background()
		if _, err := waits.Declare(ctx, f.orch.ID, "Ship it?"); err != nil {
			t.Fatal(err)
		}
		onStand := func() {
			if _, err := f.answer("mer", f.questionID(), stand.AnswerInput{Kind: stand.AnswerText, Text: "stand"}); err != nil {
				t.Fatal(err)
			}
		}
		inChat := func() { waits.UserRepliedText(ctx, f.orch.ID, "chat") }
		first, second, want := inChat, onStand, "chat"
		if standFirst {
			first, second, want = onStand, inChat, "stand"
		}
		first()
		f.now = f.now.Add(time.Second)
		second()
		if len(queued) != 2 {
			t.Fatalf("queued = %d, want 2", len(queued))
		}
		queued[1]()
		if pairs := store.Pairs(); len(pairs) != 0 {
			t.Fatalf("standFirst = %v: learner could see %+v before the first answer", standFirst, pairs)
		}
		queued[0]()
		if pairs := store.Pairs(); len(pairs) != 1 || pairs[0].Answer != want {
			t.Fatalf("standFirst = %v: pairs = %+v, want %q", standFirst, pairs, want)
		}
	}
}

// The next question, asked while the answer is on its way, changes nothing about
// which question was answered.
func TestAQuestionReplacedDuringDeliveryKeepsItsIdentity(t *testing.T) {
	f := newFixture(t)
	store, svc := learning(t, f)
	waits := declaring(f, svc)
	ctx := context.Background()
	if _, err := waits.Declare(ctx, f.orch.ID, "Ship it?"); err != nil {
		t.Fatal(err)
	}
	revision := f.card(f.questionID()).Revision
	waits.UserRepliedText(ctx, f.orch.ID, "chat says ship")
	f.sessions.onSend = func() error {
		f.now = f.now.Add(time.Second)
		for _, question := range []string{"Next one?", "Ship it?"} {
			if _, err := waits.Declare(ctx, f.orch.ID, question); err != nil {
				return err
			}
		}
		return nil
	}
	in := stand.AnswerInput{Kind: stand.AnswerText, Text: "card says ship", Revision: revision}
	if _, err := f.answer("mer", f.questionID(), in); err != nil {
		t.Fatal(err)
	}
	if pairs := store.Pairs(); len(pairs) != 1 || pairs[0].Answer != "chat says ship" {
		t.Fatalf("pairs = %+v, want only the first answer to the first question", pairs)
	}
}

func TestLivePairsAreOnePerQuestionInstance(t *testing.T) {
	f := newFixture(t)
	store, svc := learning(t, f)
	ctx := context.Background()
	for _, id := range []string{"first", "second"} {
		f.set(stand.SetInput{ID: id, Group: domain.StandGroupYou, Title: "Approve?", Detail: id,
			Options: []domain.StandOption{{Label: "Yes"}}})
		if _, err := f.answer("mer", id, stand.AnswerInput{Kind: stand.AnswerOption}); err != nil {
			t.Fatal(err)
		}
	}
	if pairs := store.Pairs(); len(pairs) != 2 {
		t.Fatalf("pairs = %+v, want one per card", pairs)
	}
	// Two chat replies that saw the same open wait.
	svc.QuestionDeclared("orch", "Ship it?")
	svc.RecordAnswer(ctx, "mer", "orch", "Ship it?", "yes")
	f.now = f.now.Add(time.Second)
	svc.RecordAnswer(ctx, "mer", "orch", "Ship it?", "and hurry")
	if pairs := store.Pairs(); len(pairs) != 3 {
		t.Fatalf("pairs = %+v, want one for the declared question", pairs)
	}
}
