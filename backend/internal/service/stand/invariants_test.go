package stand_test

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/orchestratorwait"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

// The rules a Stand card follows, whatever happens in whatever order:
//
//  1. It closes only when the owner's answer was claimed for that exact revision
//     and the agent acknowledged it, or its orchestrator updates or removes it.
//  2. Anything else, including a reply in the chat and time passing, changes no
//     card.
//  3. A send that fails or is not acknowledged leaves the card open.
//  4. Only an accepted answer closes the question its card carried.

type cardState struct {
	revision, answer, title string
	group                   domain.StandGroup
	unconfirmed             bool
}

func (c cardState) closed() bool { return c.answer != "" && !c.unconfirmed }

func snapshot(t *testing.T, f *fixture) map[string]cardState {
	t.Helper()
	items, err := f.store.ListStandItems(context.Background())
	if err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	out := map[string]cardState{}
	for _, i := range items {
		out[i.ID] = cardState{revision: i.Revision, answer: i.Answer, title: i.Title, group: i.Group, unconfirmed: i.Unconfirmed}
	}
	return out
}

func same(a, b map[string]cardState) bool {
	if len(a) != len(b) {
		return false
	}
	for id, card := range a {
		if b[id] != card {
			return false
		}
	}
	return true
}

type walk struct {
	t     *testing.T
	f     *fixture
	waits *orchestratorwait.Service
	r     *rand.Rand
	// seen are revisions a client may still be showing.
	seen map[string][]string
	log  []string
}

func (w *walk) pick(values ...string) string { return values[w.r.IntN(len(values))] }

func (w *walk) note(format string, args ...any) {
	w.log = append(w.log, fmt.Sprintf(format, args...))
}

func (w *walk) fail(format string, args ...any) {
	w.t.Helper()
	for _, line := range w.log {
		w.t.Log(line)
	}
	w.t.Fatalf(format, args...)
}

// orchestratorStep is one of the things only the orchestrator does. It may
// change or drop cards, but never answers one.
func (w *walk) orchestratorStep() {
	ctx := context.Background()
	before := snapshot(w.t, w.f)
	var err error
	switch w.r.IntN(5) {
	case 0, 1:
		in := stand.SetInput{ID: w.pick("a", "b", "c"), Group: domain.StandGroupYou, Title: w.pick("Merge?", "Ship?"), Detail: w.pick("", "Again")}
		if w.r.IntN(4) == 0 {
			in.Group = domain.StandGroupOthers
		}
		w.note("set %s %s %q %q", in.ID, in.Group, in.Title, in.Detail)
		_, _, err = w.f.svc.Set(ctx, w.f.orch.ID, in)
	case 2:
		id := w.pick("a", "b", "c", domain.StandWaitingItemID)
		w.note("remove %s", id)
		_, err = w.f.svc.Remove(ctx, w.f.orch.ID, id)
	case 3:
		question, item := w.pick("Merge?", "Ship?", "And now?"), w.pick("", "a", "b")
		w.note("declare %q about %q", question, item)
		_, err = w.waits.DeclareAbout(ctx, w.f.orch.ID, question, item)
	case 4:
		w.note("clear the question")
		_, err = w.waits.Clear(ctx, w.f.orch.ID)
	}
	if err != nil {
		w.fail("orchestrator step: %v", err)
	}
	for id, card := range snapshot(w.t, w.f) {
		if card.answer != "" && (before[id].revision != card.revision || before[id] != card) {
			w.fail("the orchestrator's step answered or accepted %s: %+v -> %+v", id, before[id], card)
		}
	}
}

// unrelatedStep is anything that is neither an answer nor the orchestrator.
func (w *walk) unrelatedStep() {
	before := snapshot(w.t, w.f)
	if w.r.IntN(2) == 0 {
		w.note("reply in the chat")
		w.waits.UserReplied(context.Background(), w.f.orch.ID)
	} else {
		step := time.Duration(w.r.IntN(300)) * time.Minute
		w.note("%s passes", step)
		w.f.now = w.f.now.Add(step)
		if _, err := w.f.svc.List(context.Background(), stand.ListFilter{}); err != nil {
			w.fail("list: %v", err)
		}
	}
	if after := snapshot(w.t, w.f); !same(before, after) {
		w.fail("cards changed without an answer or the orchestrator: %+v -> %+v", before, after)
	}
}

func (w *walk) answerStep() {
	t := w.t
	before := snapshot(t, w.f)
	for id, card := range before {
		if !slices.Contains(w.seen[id], card.revision) {
			w.seen[id] = append(w.seen[id], card.revision)
		}
	}
	id := w.pick("a", "b", "c", domain.StandWaitingItemID)
	revision := before[id].revision
	// A client can be behind: answer a version it saw earlier.
	if old := w.seen[id]; len(old) > 0 && (revision == "" || w.r.IntN(4) == 0) {
		revision = old[w.r.IntN(len(old))]
	}
	if revision == "" {
		return
	}
	outcomes := []struct {
		name string
		err  error
	}{
		{"accepted", nil},
		{"refused", apierr.Conflict("SESSION_COMPOSER_BUSY", "draft", nil)},
		{"unconfirmed", apierr.Conflict("SESSION_DELIVERY_UNCONFIRMED", "no turn", nil)},
		{"unknown", errors.New("pane write failed")},
		{"unacknowledged", nil},
	}
	outcome := outcomes[w.r.IntN(len(outcomes))]
	meanwhile := w.r.IntN(3) == 0
	w.note("answer %s at %.8s: %s, orchestrator meanwhile %v", id, revision, outcome.name, meanwhile)

	// The state the send's outcome is applied to: after anything the
	// orchestrator did while the message was on its way.
	baseline, open := before, openQuestions(t, w.f)
	var carried bool
	attempts := w.f.sessions.attempts
	w.f.sessions.onSend = func() error {
		if meanwhile {
			w.orchestratorStep()
		}
		baseline, open = snapshot(t, w.f), openQuestions(t, w.f)
		item, found, err := w.f.store.GetStandItem(context.Background(), "mer", id)
		if err != nil {
			return err
		}
		carried = found && item.Revision == revision && item.AskedBy == w.f.orch.ID
		return outcome.err
	}
	w.f.sessions.unacknowledged = outcome.name == "unacknowledged"
	defer func() { w.f.sessions.onSend, w.f.sessions.unacknowledged = nil, false }()

	_, err := w.f.answer("mer", id, stand.AnswerInput{Kind: stand.AnswerDone, Revision: revision})
	after := snapshot(t, w.f)
	if w.f.sessions.attempts == attempts {
		// Nothing was sent: a stale or already answered version.
		if err == nil || !same(before, after) {
			w.fail("nothing was sent but err = %v, cards %+v -> %+v", err, before, after)
		}
		return
	}
	if before[id].revision != revision || before[id].answer != "" {
		w.fail("sent for a version that was not open: %+v", before[id])
	}

	want := map[string]cardState{}
	for card, state := range baseline {
		want[card] = state
	}
	if claimed, ok := baseline[id]; ok && claimed.revision == revision {
		switch outcome.name {
		case "accepted":
			claimed.answer, claimed.unconfirmed = stand.DoneAnswer, false
		case "refused":
			claimed.answer, claimed.unconfirmed = "", false
		default:
			claimed.answer, claimed.unconfirmed = stand.DoneAnswer, true
		}
		want[id] = claimed
	}
	if !same(want, after) {
		w.fail("after %s: cards = %+v, want %+v", outcome.name, after, want)
	}
	if after[id].closed() && after[id].revision == revision && outcome.name != "accepted" {
		w.fail("%s closed without an accepted send", id)
	}

	wantOpen := open
	if outcome.name == "accepted" && carried {
		wantOpen = []string{}
	}
	if got := openQuestions(t, w.f); !slices.Equal(got, wantOpen) {
		w.fail("after %s: open questions = %v, want %v", outcome.name, got, wantOpen)
	}
}

func TestStandCardInvariantsHoldInAnyOrder(t *testing.T) {
	for seed := range uint64(40) {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			t.Parallel()
			f, waits := waitFixture(t)
			w := &walk{t: t, f: f, waits: waits, r: rand.New(rand.NewPCG(seed, 65)), seen: map[string][]string{}}
			for range 60 {
				switch w.r.IntN(5) {
				case 0, 1:
					w.orchestratorStep()
				case 2:
					w.unrelatedStep()
				default:
					w.answerStep()
				}
			}
		})
	}
}
