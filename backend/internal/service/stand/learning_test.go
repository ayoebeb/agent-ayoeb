package stand_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/autopilotlearn"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

// learning binds the real learning store to the fixture's Stand.
func learning(t *testing.T, f *fixture) *autopilotlearn.Store {
	t.Helper()
	store, err := autopilotlearn.Open(t.TempDir(), nil)
	if err != nil {
		t.Fatalf("open learning store: %v", err)
	}
	f.svc.SetLearner(autopilotlearn.NewService(autopilotlearn.ServiceDeps{
		Store: store, Learner: autopilotlearn.NewLearner(store, nil, nil),
	}))
	f.svc.Bind(f.sessions)
	return store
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

// Learned exactly once, only when the answer is recorded as sent, so a
// profile update never reads a provisional one.
func TestASentAnswerIsLearnedOnce(t *testing.T) {
	f := newFixture(t)
	store := learning(t, f)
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
			store := learning(t, f)
			f.set(merge())
			act(f)
			wantAnswers(t, store)
		})
	}
}

func TestGedaanAsAChoiceIsLearned(t *testing.T) {
	f := newFixture(t)
	store := learning(t, f)
	item := merge()
	item.Options = []domain.StandOption{{Label: stand.DoneAnswer}, {Label: "Nog niet"}}
	f.set(item)
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption}); err != nil {
		t.Fatal(err)
	}
	wantAnswers(t, store, stand.DoneAnswer)
}

// The identity is the card version the claim took. A card changed during
// the send changes nothing, and equal words on two cards are two decisions.
func TestTheClaimedCardVersionIsTheIdentity(t *testing.T) {
	f := newFixture(t)
	store := learning(t, f)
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

// A card answer is the owner's by construction, whatever it starts with.
func TestAReplyStartingLikeAutomationIsLearned(t *testing.T) {
	f := newFixture(t)
	store := learning(t, f)
	f.set(merge())
	in := stand.AnswerInput{Kind: stand.AnswerText, Text: "Caveat: only on staging"}
	if _, err := f.answer("mer", "merge-42", in); err != nil {
		t.Fatal(err)
	}
	wantAnswers(t, store, "Caveat: only on staging")
}
