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

// The rules of the Stand, whatever happens in whatever order:
//
//  1. An answer is only a message. It marks the one version it was given to as
//     answered, removes nothing and touches no notify-user wait.
//  2. A refused send leaves that version open.
//  3. A card is replaced or removed only by its orchestrator, by the owner's
//     Dismiss of that version, or by expiring.
//  4. A new version is open.
//  5. Whatever is done to one card, a question card included, changes no other.

type cardState struct {
	revision, answer, title string
	group                   domain.StandGroup
	unconfirmed             bool
	// answeredAt is in Unix nanoseconds; zero while open.
	answeredAt int64
}

func (c cardState) expired(now time.Time) bool {
	return c.answeredAt != 0 && now.Sub(time.Unix(0, c.answeredAt)) >= stand.AnsweredFor
}

func snapshot(t *testing.T, f *fixture) map[string]cardState {
	t.Helper()
	items, err := f.store.ListStandItems(context.Background())
	if err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	out := map[string]cardState{}
	for _, i := range items {
		out[i.ID] = cardState{revision: i.Revision, answer: i.Answer, title: i.Title, group: i.Group, unconfirmed: i.Unconfirmed}
		if i.Answered() {
			card := out[i.ID]
			card.answeredAt = i.AnsweredAt.UnixNano()
			out[i.ID] = card
		}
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
	// target is the one card the step is about.
	var target string
	switch w.r.IntN(5) {
	case 0, 1:
		in := stand.SetInput{ID: w.pick("a", "b", "c"), Group: domain.StandGroupYou, Title: w.pick("Merge?", "Ship?"), Detail: w.pick("", "Again")}
		if w.r.IntN(4) == 0 {
			in.Group = domain.StandGroupOthers
		}
		w.note("set %s %s %q %q", in.ID, in.Group, in.Title, in.Detail)
		target = in.ID
		_, _, err = w.f.svc.Set(ctx, w.f.orch.ID, in)
	case 2:
		target = w.pick("a", "b", "c", w.f.questionID())
		w.note("remove %s", target)
		_, err = w.f.svc.Remove(ctx, w.f.orch.ID, target)
	case 3:
		question := w.pick("Merge?", "Ship?", "And now?")
		w.note("declare %q", question)
		target = w.f.questionID()
		_, err = w.waits.Declare(ctx, w.f.orch.ID, question)
		old, had := before[target]
		if had && old.title == question && !old.expired(w.f.now) && snapshot(w.t, w.f)[target] != old {
			w.fail("the same words changed the question card: %+v -> %+v", old, snapshot(w.t, w.f)[target])
		}
	case 4:
		w.note("clear the question")
		target = w.f.questionID()
		_, err = w.waits.Clear(ctx, w.f.orch.ID)
	}
	if err != nil {
		w.fail("orchestrator step: %v", err)
	}
	after := snapshot(w.t, w.f)
	for id, card := range before {
		// Setting a new item may clean up expired ones.
		if id != target && after[id] != card && !card.expired(w.f.now) {
			w.fail("the step on %s changed %s: %+v -> %+v", target, id, card, after[id])
		}
	}
	for id, card := range after {
		if old, ok := before[id]; ok && old.revision == card.revision {
			if card != old {
				w.fail("the orchestrator's step changed %s without a new version: %+v -> %+v", id, old, card)
			}
		} else if card.answer != "" {
			w.fail("the orchestrator's step made an answered version of %s: %+v", id, card)
		}
	}
}

// unrelatedStep is a reply in the chat or time passing. Neither changes a card;
// time only stops showing an answered one after a while.
func (w *walk) unrelatedStep() {
	ctx := context.Background()
	before := snapshot(w.t, w.f)
	if w.r.IntN(2) == 0 {
		w.note("reply in the chat")
		w.waits.UserReplied(ctx, w.f.orch.ID)
	} else {
		step := time.Duration(w.r.IntN(300)) * time.Minute
		w.note("%s passes", step)
		w.f.now = w.f.now.Add(step)
	}
	if after := snapshot(w.t, w.f); !same(before, after) {
		w.fail("cards changed without an answer, a dismissal or the orchestrator: %+v -> %+v", before, after)
	}
	items, err := w.f.store.ListStandItems(ctx)
	if err != nil {
		w.fail("list: %v", err)
	}
	want := []string{}
	for _, item := range items {
		if !item.Answered() || w.f.now.Sub(item.AnsweredAt) < stand.AnsweredFor {
			want = append(want, item.ID)
		}
	}
	got := ids(w.f.items())
	slices.Sort(want)
	slices.Sort(got)
	if !slices.Equal(got, want) {
		w.fail("shown = %v, want %v", got, want)
	}
}

// seenRevision is a version a client may be showing of the item, usually the
// current one; empty when it never saw one.
func (w *walk) seenRevision(id string, before map[string]cardState) string {
	for card, state := range before {
		if !slices.Contains(w.seen[card], state.revision) {
			w.seen[card] = append(w.seen[card], state.revision)
		}
	}
	revision := before[id].revision
	// A client can be behind: use a version it saw earlier.
	if old := w.seen[id]; len(old) > 0 && (revision == "" || w.r.IntN(4) == 0) {
		revision = old[w.r.IntN(len(old))]
	}
	return revision
}

// dismissStep is the owner removing the version they see.
func (w *walk) dismissStep() {
	before, open := snapshot(w.t, w.f), openQuestions(w.t, w.f)
	id := w.pick("a", "b", "c", w.f.questionID())
	revision := w.seenRevision(id, before)
	if revision == "" {
		return
	}
	w.note("dismiss %s at %.8s", id, revision)
	err := w.f.svc.Dismiss(context.Background(), "mer", id, revision)
	want := map[string]cardState{}
	for card, state := range before {
		if card != id || state.revision != revision {
			want[card] = state
		}
	}
	if (err == nil) != (len(want) < len(before)) {
		w.fail("dismiss: err = %v, cards %+v", err, before)
	}
	if after := snapshot(w.t, w.f); !same(want, after) {
		w.fail("after dismiss: cards = %+v, want %+v", after, want)
	}
	if got := openQuestions(w.t, w.f); !slices.Equal(got, open) {
		w.fail("dismiss changed the open questions: %v -> %v", open, got)
	}
}
func (w *walk) answerStep() {
	t := w.t
	before := snapshot(t, w.f)
	id := w.pick("a", "b", "c", w.f.questionID())
	revision := w.seenRevision(id, before)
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
	}
	outcome := outcomes[w.r.IntN(len(outcomes))]
	meanwhile := w.r.IntN(3) == 0
	w.note("answer %s at %.8s: %s, orchestrator meanwhile %v", id, revision, outcome.name, meanwhile)

	// The state the send's outcome is applied to: after anything the
	// orchestrator did while the message was on its way.
	baseline, open := before, openQuestions(t, w.f)
	attempts := w.f.sessions.attempts
	w.f.sessions.onSend = func() error {
		if meanwhile {
			w.orchestratorStep()
		}
		baseline, open = snapshot(t, w.f), openQuestions(t, w.f)
		return outcome.err
	}
	defer func() { w.f.sessions.onSend = nil }()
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
			claimed.answer, claimed.unconfirmed, claimed.answeredAt = "", false, 0
		default:
			claimed.answer, claimed.unconfirmed = stand.DoneAnswer, true
		}
		want[id] = claimed
	}
	if !same(want, after) {
		w.fail("after %s: cards = %+v, want %+v", outcome.name, after, want)
	}
	if got := openQuestions(t, w.f); !slices.Equal(got, open) {
		w.fail("the answer changed the open questions: %v -> %v", open, got)
	}
}
func TestStandCardInvariantsHoldInAnyOrder(t *testing.T) {
	for seed := range uint64(40) {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			t.Parallel()
			f, waits := waitFixture(t)
			w := &walk{t: t, f: f, waits: waits, r: rand.New(rand.NewPCG(seed, 65)), seen: map[string][]string{}}
			for range 60 {
				switch w.r.IntN(6) {
				case 0, 1:
					w.orchestratorStep()
				case 2:
					w.unrelatedStep()
				case 3:
					w.dismissStep()
				default:
					w.answerStep()
				}
			}
		})
	}
}
