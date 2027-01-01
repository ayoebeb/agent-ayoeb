package standalerts

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/push/webpush"
)

func down() result { return result{webpush.Failed, &webpush.SendError{Status: 503}} }

func limit(after time.Duration) result {
	return result{webpush.Failed, &webpush.SendError{Status: 429, RetryAfter: after}}
}

func attempts(r *rig) int { return len(r.sender.messages()) }

func TestAFailedSendIsRepeatedWithAGrowingPause(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.sender.script = []result{down(), down()}
	r.engine.Offer(card("a", "Kies een provider"))

	r.clock.advance(DefaultWindow)
	if attempts(r) != 1 {
		t.Fatalf("%d attempts after the window, want 1", attempts(r))
	}
	r.clock.advance(time.Minute - time.Second)
	if attempts(r) != 1 {
		t.Fatal("repeated before the first pause of 1 minute")
	}
	r.clock.advance(time.Second)
	if attempts(r) != 2 {
		t.Fatalf("%d attempts after 1 minute, want 2", attempts(r))
	}
	r.clock.advance(5*time.Minute - time.Second)
	if attempts(r) != 2 {
		t.Fatal("repeated before the second pause of 5 minutes")
	}
	r.clock.advance(time.Second)
	if attempts(r) != 3 {
		t.Fatalf("%d attempts after 5 more minutes, want 3", attempts(r))
	}
	// The third attempt got through: nothing more goes out.
	r.clock.advance(time.Hour)
	if attempts(r) != 3 {
		t.Fatalf("%d attempts, a delivered message was sent again", attempts(r))
	}
	if msgs := r.sender.messages(); msgs[2].Body != "Kies een provider" || msgs[2].Title != "Bali POS" {
		t.Fatalf("the repeat says %+v", msgs[2])
	}
}

func TestTheRepeatsStopAfterTheLastPause(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.sender.script = []result{down(), down(), down(), down(), down(), down()}
	r.engine.Offer(card("a", "Kies"))
	r.clock.advance(DefaultWindow + time.Minute + 5*time.Minute + 15*time.Minute)
	if attempts(r) != 4 {
		t.Fatalf("%d attempts, want the first and three repeats", attempts(r))
	}
	r.clock.advance(24 * time.Hour)
	if attempts(r) != 4 {
		t.Fatalf("%d attempts, it kept trying", attempts(r))
	}
	if r.clock.pending() != 0 {
		t.Fatal("a timer is still waiting")
	}
}

func TestPermanentRefusalsAndGoneSubscriptionsAreNotRepeated(t *testing.T) {
	cases := map[string]result{
		"too large":        {webpush.Failed, &webpush.SendError{Status: 413}},
		"bad request":      {webpush.Failed, &webpush.SendError{Status: 400}},
		"forbidden":        {webpush.Failed, &webpush.SendError{Status: 403}},
		"refused endpoint": {webpush.Failed, errors.New("webpush: this push service is not allowed")},
		"gone":             {webpush.Gone, nil},
	}
	for name, answer := range cases {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
			r.sender.script = []result{answer}
			r.engine.Offer(card("a", "Kies"))
			r.clock.advance(DefaultWindow)
			r.clock.advance(2 * time.Hour)
			if attempts(r) != 1 {
				t.Fatalf("%d attempts, want 1", attempts(r))
			}
		})
	}
}

func TestRetryAfterIsHonouredWithinASaneCap(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.sender.script = []result{limit(10 * time.Minute), limit(5 * time.Hour)}
	r.engine.Offer(card("a", "Kies"))
	r.clock.advance(DefaultWindow)

	r.clock.advance(10*time.Minute - time.Second)
	if attempts(r) != 1 {
		t.Fatal("repeated before the 10 minutes the push service asked for")
	}
	r.clock.advance(time.Second)
	if attempts(r) != 2 {
		t.Fatalf("%d attempts, want the repeat after Retry-After", attempts(r))
	}
	// The second answer asks for 5 hours; the cap is 30 minutes.
	r.clock.advance(maxRetryAfter - time.Second)
	if attempts(r) != 2 {
		t.Fatal("repeated before the cap")
	}
	r.clock.advance(time.Second)
	if attempts(r) != 3 {
		t.Fatalf("%d attempts, want the repeat at the cap", attempts(r))
	}
}

func TestARepeatMergesWithNewerItemsAndSaysThemAllInOneMessage(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.sender.script = []result{down()}
	r.engine.Offer(card("a", "Eerste"))
	r.clock.advance(DefaultWindow)
	r.engine.Offer(card("b", "Tweede"))
	// The newer item does not bring the repeat forward.
	r.clock.advance(DefaultWindow)
	if attempts(r) != 1 {
		t.Fatalf("%d attempts, the pause was not kept", attempts(r))
	}
	r.clock.advance(time.Minute)
	msgs := r.sender.messages()
	if len(msgs) != 2 || msgs[1].Body != "2 dingen wachten op je" {
		t.Fatalf("%+v", msgs)
	}
}

func TestARepeatChecksAgainThatTheItemIsStillOpen(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.sender.script = []result{down()}
	open := true
	c := card("a", "Kies")
	c.StillOpen = func(context.Context) bool { return open }
	r.engine.Offer(c)
	r.clock.advance(DefaultWindow)
	open = false // answered while the push service was down
	r.clock.advance(time.Hour)
	if attempts(r) != 1 {
		t.Fatalf("%d attempts, an answered item was sent again", attempts(r))
	}
}

func TestARepeatThatFallsInQuietHoursWaitsForTheMorning(t *testing.T) {
	// 22:59 in Amsterdam, a minute before the quiet hours.
	r := newRig(t, time.Date(2027, 1, 13, 21, 59, 0, 0, time.UTC), phoneSub(amsterdam, "23:00", "07:30"))
	r.sender.script = []result{down()}
	r.engine.Offer(card("a", "Kies"))
	r.clock.advance(DefaultWindow) // the first attempt fails at 22:59:45
	r.clock.advance(time.Minute)   // the repeat is due at 23:00:45: quiet
	if attempts(r) != 1 {
		t.Fatalf("%d attempts, the repeat was sent in the quiet hours", attempts(r))
	}
	r.clock.advance(8 * time.Hour) // 07:00 local
	if attempts(r) != 1 {
		t.Fatal("sent before the quiet hours ended")
	}
	r.clock.advance(time.Hour) // 08:00 local
	if attempts(r) != 2 {
		t.Fatalf("%d attempts, want the summary after the quiet hours", attempts(r))
	}
}

func TestWhatWasSentOrDroppedOnPurposeIsSettledAndAFailureIsNot(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.sender.script = []result{down()}
	r.engine.Offer(card("a", "Kies"))
	r.clock.advance(DefaultWindow)
	if at := r.sender.settled["phone"]; !at.IsZero() {
		t.Fatalf("a failed send was recorded as settled at %v", at)
	}
	r.clock.advance(time.Minute)
	want := midday.Add(DefaultWindow + time.Minute)
	if at := r.sender.settled["phone"]; !at.Equal(want) {
		t.Fatalf("settled at %v, want %v", at, want)
	}

	// Answered before it was sent: nothing goes out, and it counts as dealt with.
	r2 := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	c := card("b", "Weg")
	c.StillOpen = func(context.Context) bool { return false }
	r2.engine.Offer(c)
	r2.clock.advance(DefaultWindow)
	if at := r2.sender.settled["phone"]; !at.Equal(midday.Add(DefaultWindow)) {
		t.Fatalf("settled at %v", at)
	}
}

func arisen(id string, category domain.StandCategory, title string, at time.Time) domain.StandItem {
	item := standItem(id, category, title)
	item.CreatedAt = at
	return item
}

func TestARestartDuringQuietHoursStillSendsTheMorningSummary(t *testing.T) {
	// 23:30 in Amsterdam: quiet hours. Two items arrived, and the process dies before 07:30.
	night := time.Date(2027, 1, 13, 22, 30, 0, 0, time.UTC)
	r := newRig(t, night, phoneSub(amsterdam, "23:00", "07:30"))
	a := arisen("a", domain.StandCategoryDecide, "Eerste", night.Add(-10*time.Minute))
	b := arisen("b", domain.StandCategoryTest, "Tweede", night.Add(-5*time.Minute))
	// The phone settled everything before these arrived (an earlier message).
	r.sender.settled = map[string]time.Time{"phone": night.Add(-time.Hour)}

	// The new process starts (a fresh engine; the phone's record survives in the store).
	revived := New(Config{Deliver: r.sender, Clock: r.clock})
	NewStandWatcher(revived, stored(a, b)).Rehydrate([]domain.StandItem{a, b})

	r.clock.advance(DefaultWindow)
	if attempts(r) != 0 {
		t.Fatal("sent during the quiet hours")
	}
	r.clock.advance(9 * time.Hour) // 08:30 local
	msgs := r.sender.messages()
	if len(msgs) != 1 || msgs[0].Body != "2 dingen wachten op je" {
		t.Fatalf("morning summary %+v", msgs)
	}
}

func TestANormalRestartDoesNotAnnounceWhatThePhoneAlreadyHad(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	a := arisen("a", domain.StandCategoryDecide, "Eerste", midday.Add(-10*time.Second))
	w := NewStandWatcher(r.engine, stored(a))
	w.ItemSet(a, true)
	r.clock.advance(DefaultWindow)
	if attempts(r) != 1 {
		t.Fatalf("%d messages, want 1", attempts(r))
	}

	// Ayo restarts (an update): every open item is read again.
	revived := New(Config{Deliver: r.sender, Clock: r.clock})
	NewStandWatcher(revived, stored(a)).Rehydrate([]domain.StandItem{a})
	r.clock.advance(time.Hour)
	if attempts(r) != 1 {
		t.Fatalf("%d messages, a restart announced the item again", attempts(r))
	}

	// One that arrived after that message is still new to the phone.
	c := arisen("c", domain.StandCategoryDo, "Nieuw", r.clock.Now().Add(-time.Minute))
	NewStandWatcher(revived, stored(a, c)).Rehydrate([]domain.StandItem{a, c})
	r.clock.advance(DefaultWindow)
	if msgs := r.sender.messages(); len(msgs) != 2 || msgs[1].Body != "Nieuw" {
		t.Fatalf("%+v", msgs)
	}
}

func TestAnItemTheOwnerCouldSeeByOpeningTheAppIsNotAnnouncedAfterARestart(t *testing.T) {
	sub := phoneSub(amsterdam, "23:00", "07:30")
	// The app re-announces the phone whenever it opens, which updates the subscription.
	sub.UpdatedAt = midday.Add(-time.Minute)
	r := newRig(t, midday, sub)
	a := arisen("a", domain.StandCategoryDecide, "Gezien", midday.Add(-time.Hour))
	NewStandWatcher(r.engine, stored(a)).Rehydrate([]domain.StandItem{a})
	r.clock.advance(time.Hour)
	if attempts(r) != 0 {
		t.Fatalf("%d messages about something the owner had opened the app after", attempts(r))
	}
}

func TestItemsWithoutAnyTimeAreNotGuessedAt(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	a := standItem("a", domain.StandCategoryDecide, "Zonder tijd")
	NewStandWatcher(r.engine, stored(a)).Rehydrate([]domain.StandItem{a})
	r.clock.advance(time.Hour)
	if attempts(r) != 0 {
		t.Fatal("an item of unknown age was announced")
	}
}

func TestLaterItemsDueYesterdayOrTodayAreNotAnnouncedAgainAtStart(t *testing.T) {
	// 13:00 in Amsterdam on 13 January: yesterday's and today's 00:00 are behind us.
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	yesterday := standItem("y", domain.StandCategoryLater, "Gisteren")
	yesterday.Due = "2027-01-12"
	today := standItem("t", domain.StandCategoryLater, "Vandaag")
	today.Due = "2027-01-13"
	ahead := standItem("f", domain.StandCategoryLater, "Overmorgen")
	ahead.Due = "2027-01-15"

	w := NewStandWatcher(r.engine, stored(yesterday, today, ahead))
	w.Rehydrate([]domain.StandItem{yesterday, today, ahead})
	if r.clock.pending() != 1 {
		t.Fatalf("%d timers, want only the due day still to come", r.clock.pending())
	}
	r.clock.advance(time.Hour)
	if attempts(r) != 0 {
		t.Fatalf("%+v: a due day that had started was announced again", r.sender.messages())
	}
	r.clock.advance(3 * 24 * time.Hour)
	if msgs := r.sender.messages(); len(msgs) != 1 || msgs[0].Body != "Overmorgen" {
		t.Fatalf("%+v", msgs)
	}
}

func TestSettingAnItemAsideForTodayStillAnnouncesIt(t *testing.T) {
	// Only a restart skips a started day; the owner setting an item aside for today still hears of it.
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	today := standItem("t", domain.StandCategoryLater, "Vandaag")
	today.Due = "2027-01-13"
	NewStandWatcher(r.engine, stored(today)).ItemSet(today, false)
	r.clock.advance(DefaultWindow)
	if attempts(r) != 1 {
		t.Fatalf("%d messages, want 1", attempts(r))
	}
}
