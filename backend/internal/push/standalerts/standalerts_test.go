package standalerts

import (
	"context"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/push/webpush"
)

// fakeClock is time that only moves when a test says so.
type fakeClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []*fakeTimer
}

type fakeTimer struct {
	c       *fakeClock
	at      time.Time
	f       func()
	stopped bool
}

func (t *fakeTimer) Stop() bool {
	t.c.mu.Lock()
	defer t.c.mu.Unlock()
	was := !t.stopped
	t.stopped = true
	return was
}

func newClock(at time.Time) *fakeClock { return &fakeClock{now: at} }

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) AfterFunc(d time.Duration, f func()) Timer {
	c.mu.Lock()
	defer c.mu.Unlock()
	t := &fakeTimer{c: c, at: c.now.Add(d), f: f}
	c.timers = append(c.timers, t)
	return t
}

func (c *fakeClock) pending() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for _, t := range c.timers {
		if !t.stopped {
			n++
		}
	}
	return n
}

// advance moves time forward, running every timer that falls due on the way, in order.
func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	target := c.now.Add(d)
	c.mu.Unlock()
	for {
		c.mu.Lock()
		sort.SliceStable(c.timers, func(i, j int) bool { return c.timers[i].at.Before(c.timers[j].at) })
		var next *fakeTimer
		for _, t := range c.timers {
			if !t.stopped && !t.at.After(target) {
				next = t
				break
			}
		}
		if next == nil {
			c.now = target
			c.mu.Unlock()
			return
		}
		next.stopped = true
		if next.at.After(c.now) {
			c.now = next.at
		}
		c.mu.Unlock()
		next.f()
	}
}

type sent struct {
	sub    webpush.Subscription
	notice webpush.Notice
}

type result struct {
	outcome webpush.Outcome
	err     error
}

type fakeSender struct {
	mu    sync.Mutex
	subs  []webpush.Subscription
	sent  []sent
	gone  bool
	fails bool
	// script is what the next sends answer, in order; when it is empty a send is delivered.
	script []result
	// settled is what the engine recorded as dealt with, per subscription (like the store does).
	settled map[string]time.Time
}

func (f *fakeSender) Subscriptions() []webpush.Subscription {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := append([]webpush.Subscription(nil), f.subs...)
	for i := range out {
		if at, ok := f.settled[out[i].ID]; ok {
			out[i].SettledAt = at
		}
	}
	return out
}

func (f *fakeSender) Deliver(_ context.Context, sub webpush.Subscription, n webpush.Notice) (webpush.Outcome, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, sent{sub, n})
	if len(f.script) > 0 {
		next := f.script[0]
		f.script = f.script[1:]
		return next.outcome, next.err
	}
	return webpush.Delivered, nil
}

func (f *fakeSender) MarkSettled(id string, at time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.settled == nil {
		f.settled = map[string]time.Time{}
	}
	if at.After(f.settled[id]) {
		f.settled[id] = at
	}
	return nil
}

func (f *fakeSender) messages() []webpush.Notice {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]webpush.Notice, 0, len(f.sent))
	for _, s := range f.sent {
		out = append(out, s.notice)
	}
	return out
}

var amsterdam = "Europe/Amsterdam"

func phoneSub(tz, from, to string) webpush.Subscription {
	return webpush.Subscription{ID: "phone", Endpoint: "https://web.push.apple.com/x", Timezone: tz, QuietFrom: from, QuietTo: to, AppURL: "https://pc.example/m/"}
}

type rig struct {
	t      *testing.T
	clock  *fakeClock
	sender *fakeSender
	engine *Engine
	badge  int
}

func newRig(t *testing.T, start time.Time, sub webpush.Subscription) *rig {
	t.Helper()
	r := &rig{t: t, clock: newClock(start), sender: &fakeSender{subs: []webpush.Subscription{sub}}, badge: 1}
	r.engine = New(Config{
		Deliver: r.sender, Clock: r.clock,
		ProjectName: func(_ context.Context, id domain.ProjectID) string {
			return map[domain.ProjectID]string{"p1": "Bali POS", "p2": "Website"}[id]
		},
		Badge: func(context.Context) (int, error) { return r.badge, nil },
	})
	return r
}

// noon UTC on a weekday: not in quiet hours in Europe/Amsterdam (13:00 local).
var midday = time.Date(2027, 1, 13, 12, 0, 0, 0, time.UTC)

func card(key, title string) Candidate {
	return Candidate{Key: key, ProjectID: "p1", Title: title, Target: "item/p1/" + key, Open: CardLink("item", "p1", key)}
}

func TestOneItemIsOneMessageWithProjectAndCardTitleOnly(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.badge = 4
	c := card("a", "Kies de betaalprovider")
	c.Open = CardLink("item", "p1", "a")
	r.engine.Offer(c)
	if len(r.sender.messages()) != 0 {
		t.Fatal("a message went out before the bundling window ended")
	}
	r.clock.advance(DefaultWindow)
	msgs := r.sender.messages()
	if len(msgs) != 1 {
		t.Fatalf("%d messages", len(msgs))
	}
	n := msgs[0]
	if n.Title != "Bali POS" || n.Body != "Kies de betaalprovider" {
		t.Fatalf("the message is %q / %q, want the project and the card title", n.Title, n.Body)
	}
	if n.Open != "?kaart=item&p=p1&i=a" {
		t.Fatalf("a tap opens %q", n.Open)
	}
	if n.Badge == nil || *n.Badge != 4 {
		t.Fatalf("badge %v", n.Badge)
	}
}

func TestSeveralItemsInAShortWindowAreOneMessage(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.engine.Offer(card("a", "Een"))
	r.clock.advance(10 * time.Second)
	r.engine.Offer(card("b", "Twee"))
	r.clock.advance(10 * time.Second)
	r.engine.Offer(Candidate{Key: "c", ProjectID: "p2", Title: "Drie"})
	r.clock.advance(DefaultWindow)
	msgs := r.sender.messages()
	if len(msgs) != 1 || msgs[0].Body != "3 dingen wachten op je" || msgs[0].Title != "Ayo" || msgs[0].Open != "" {
		t.Fatalf("%+v", msgs)
	}
	// Later, outside that window, a new item is a message of its own.
	r.clock.advance(time.Hour)
	r.engine.Offer(card("d", "Vier"))
	r.clock.advance(DefaultWindow)
	if msgs := r.sender.messages(); len(msgs) != 2 || msgs[1].Body != "Vier" {
		t.Fatalf("%+v", msgs)
	}
}

func TestTheSameQuestionIsNeverSentTwice(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	// As a Stand card and as a notification of the same wait: one key.
	if !r.engine.Offer(Candidate{Key: "q:ses1", ProjectID: "p1", Title: "Mag ik doorgaan?"}) {
		t.Fatal("first offer refused")
	}
	if r.engine.Offer(Candidate{Key: "q:ses1", ProjectID: "p1", Title: "De orchestrator wacht op je antwoord."}) {
		t.Fatal("the second offer of one question was accepted")
	}
	r.clock.advance(DefaultWindow)
	if msgs := r.sender.messages(); len(msgs) != 1 || msgs[0].Body != "Mag ik doorgaan?" {
		t.Fatalf("%+v", msgs)
	}
	// Offered again after it was sent, while still open (an edit): silent too.
	r.engine.Offer(Candidate{Key: "q:ses1", ProjectID: "p1", Title: "Mag ik doorgaan? (aangepast)"})
	r.clock.advance(time.Hour)
	if len(r.sender.messages()) != 1 {
		t.Fatal("an open question was sent again")
	}
	// Once it is answered, the next question with that key is new.
	r.engine.Closed("q:ses1")
	r.engine.Offer(Candidate{Key: "q:ses1", ProjectID: "p1", Title: "Nog een vraag"})
	r.clock.advance(DefaultWindow)
	if len(r.sender.messages()) != 2 {
		t.Fatal("a new question after an answer was not sent")
	}
}

func TestNothingIsSentForAnItemAnsweredInTheMeantime(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.engine.Offer(card("a", "Een"))
	r.engine.Offer(card("b", "Twee"))
	r.engine.Closed("a") // answered from the desktop before the window ended
	r.clock.advance(DefaultWindow)
	if msgs := r.sender.messages(); len(msgs) != 1 || msgs[0].Body != "Twee" {
		t.Fatalf("%+v", msgs)
	}
	// All answered: no message at all.
	r.engine.Offer(card("c", "Drie"))
	r.engine.Closed("c")
	r.clock.advance(DefaultWindow)
	if len(r.sender.messages()) != 1 {
		t.Fatal("a message was sent for an answered item")
	}
}

func TestTheItemIsCheckedAgainJustBeforeSending(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	open := true
	checks := 0
	c := card("a", "Een")
	c.StillOpen = func(context.Context) bool { checks++; return open }
	r.engine.Offer(c)
	r.clock.advance(DefaultWindow - time.Second)
	if checks != 0 {
		t.Fatal("the state was read before the message was due: that is polling")
	}
	open = false // answered, and no event reached us
	r.clock.advance(time.Second)
	if checks != 1 || len(r.sender.messages()) != 0 {
		t.Fatalf("checks %d, messages %v", checks, r.sender.messages())
	}
}

func TestNothingIsSentAboutACardThePhoneHasOpen(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.engine.Offer(card("a", "Een"))
	r.engine.SetViewing("phone", "item/p1/a")
	r.clock.advance(DefaultWindow)
	if len(r.sender.messages()) != 0 {
		t.Fatal("a message came for the card the owner is looking at")
	}
	// A different card is still announced, and the open one is left out of a bundle.
	r.engine.SetViewing("phone", "item/p1/b")
	r.engine.Offer(card("b", "Twee"))
	r.engine.Offer(card("c", "Drie"))
	r.clock.advance(DefaultWindow)
	if msgs := r.sender.messages(); len(msgs) != 1 || msgs[0].Body != "Drie" {
		t.Fatalf("%+v", msgs)
	}
	// Closing the card, or letting the phone stop renewing it, ends the silence.
	r.engine.SetViewing("phone", "item/p1/d")
	r.engine.SetViewing("phone", "")
	r.engine.Offer(card("d", "Vier"))
	r.clock.advance(DefaultWindow)
	if len(r.sender.messages()) != 2 {
		t.Fatal("a closed card still silenced its message")
	}
	r.engine.SetViewing("phone", "item/p1/e")
	r.clock.advance(3 * time.Minute) // the phone stopped renewing
	r.engine.Offer(card("e", "Vijf"))
	r.clock.advance(DefaultWindow)
	if len(r.sender.messages()) != 3 {
		t.Fatal("an old 'open' claim silenced a message")
	}
}

func TestQuietHoursHoldMessagesAndOneSummaryFollows(t *testing.T) {
	// 22:50 UTC = 23:50 in Amsterdam in January.
	r := newRig(t, time.Date(2027, 1, 13, 22, 50, 0, 0, time.UTC), phoneSub(amsterdam, "23:00", "07:30"))
	r.engine.Offer(card("a", "Een"))
	r.clock.advance(DefaultWindow) // the window ends at 23:50:45
	r.engine.Offer(card("b", "Twee"))
	r.clock.advance(time.Hour)
	r.engine.Offer(card("c", "Drie"))
	r.clock.advance(5 * time.Hour) // 04:50:45 UTC = 05:50 local
	if len(r.sender.messages()) != 0 {
		t.Fatalf("a message was sent in the quiet hours: %+v", r.sender.messages())
	}
	r.clock.advance(time.Hour + 39*time.Minute + 14*time.Second) // 06:29:59 UTC = 07:29:59 local
	if len(r.sender.messages()) != 0 {
		t.Fatal("a message came before the quiet hours ended")
	}
	r.clock.advance(time.Second) // 07:30 local
	msgs := r.sender.messages()
	if len(msgs) != 1 || msgs[0].Body != "3 dingen wachten op je" {
		t.Fatalf("after the quiet hours: %+v", msgs)
	}
	r.clock.advance(24 * time.Hour)
	if len(r.sender.messages()) != 1 {
		t.Fatal("more than one summary")
	}
}

func TestAnItemAnsweredDuringTheNightIsNotInTheSummary(t *testing.T) {
	r := newRig(t, time.Date(2027, 1, 13, 22, 50, 0, 0, time.UTC), phoneSub(amsterdam, "23:00", "07:30"))
	r.engine.Offer(card("a", "Een"))
	r.engine.Offer(card("b", "Twee"))
	r.clock.advance(DefaultWindow)
	r.engine.Closed("a")
	r.clock.advance(9 * time.Hour)
	if msgs := r.sender.messages(); len(msgs) != 1 || msgs[0].Body != "Twee" {
		t.Fatalf("%+v", msgs)
	}
}

func TestQuietHoursFollowTheClockAcrossDaylightSavingChanges(t *testing.T) {
	// Spring: Europe/Amsterdam goes from 02:00 to 03:00 on 2027-03-28. The night
	// that starts at 23:30 local on the 27th is an hour shorter, so quiet ends at
	// 07:30 CEST = 05:30 UTC, not 06:30.
	r := newRig(t, time.Date(2027, 3, 27, 22, 30, 0, 0, time.UTC), phoneSub(amsterdam, "23:00", "07:30"))
	r.engine.Offer(card("a", "Een"))
	r.clock.advance(7*time.Hour - time.Second) // 05:29:59 UTC = 07:29:59 CEST
	if len(r.sender.messages()) != 0 {
		t.Fatal("sent before 07:30 local on the spring-forward morning")
	}
	r.clock.advance(time.Second)
	if len(r.sender.messages()) != 1 {
		t.Fatal("not sent at 07:30 local on the spring-forward morning")
	}

	// Autumn: the clock goes back on 2027-10-31, the night is an hour longer.
	// From 00:30 CEST (22:30 UTC on the 30th) quiet ends at 07:30 CET = 06:30 UTC.
	r = newRig(t, time.Date(2027, 10, 30, 22, 30, 0, 0, time.UTC), phoneSub(amsterdam, "23:00", "07:30"))
	r.engine.Offer(card("a", "Een"))
	r.clock.advance(8*time.Hour - time.Second) // 06:29:59 UTC = 07:29:59 CET
	if len(r.sender.messages()) != 0 {
		t.Fatal("sent before 07:30 local on the fall-back morning")
	}
	r.clock.advance(time.Second)
	if len(r.sender.messages()) != 1 {
		t.Fatal("not sent at 07:30 local on the fall-back morning")
	}
}

func TestQuietRanges(t *testing.T) {
	ams, _ := time.LoadLocation(amsterdam)
	ny, _ := time.LoadLocation("America/New_York")
	at := func(y int, mo time.Month, d, h, m int, loc *time.Location) time.Time {
		return time.Date(y, mo, d, h, m, 0, 0, loc)
	}
	cases := []struct {
		name     string
		now      time.Time
		loc      *time.Location
		from, to string
		quiet    bool
		ends     time.Time
	}{
		{"just before the night starts", at(2027, 1, 13, 22, 59, ams), ams, "23:00", "07:30", false, time.Time{}},
		{"the night starts at 23:00", at(2027, 1, 13, 23, 0, ams), ams, "23:00", "07:30", true, at(2027, 1, 14, 7, 30, ams)},
		{"after midnight", at(2027, 1, 14, 0, 15, ams), ams, "23:00", "07:30", true, at(2027, 1, 14, 7, 30, ams)},
		{"the night ends at 07:30", at(2027, 1, 14, 7, 30, ams), ams, "23:00", "07:30", false, time.Time{}},
		{"in another zone, in its own local time", at(2027, 6, 15, 3, 30, time.UTC), ny, "23:00", "07:30", true, at(2027, 6, 15, 7, 30, ny)},
		{"midday in Amsterdam is night in New York", at(2027, 6, 15, 10, 0, time.UTC), ams, "23:00", "07:30", false, time.Time{}},
		{"and there it is quiet", at(2027, 6, 15, 10, 0, time.UTC), ny, "23:00", "07:30", true, at(2027, 6, 15, 7, 30, ny)},
		{"a range inside one day", at(2027, 1, 13, 13, 0, ams), ams, "12:00", "14:00", true, at(2027, 1, 13, 14, 0, ams)},
		{"outside a range inside one day", at(2027, 1, 13, 15, 0, ams), ams, "12:00", "14:00", false, time.Time{}},
		{"no quiet hours", at(2027, 1, 13, 3, 0, ams), ams, "", "", false, time.Time{}},
		{"equal times mean none", at(2027, 1, 13, 3, 0, ams), ams, "07:00", "07:00", false, time.Time{}},
		{"not a time", at(2027, 1, 13, 3, 0, ams), ams, "25:00", "07:30", false, time.Time{}},
	}
	for _, c := range cases {
		quiet, ends := Quiet(c.now, c.loc, c.from, c.to)
		if quiet != c.quiet || (quiet && !ends.Equal(c.ends)) {
			t.Errorf("%s: quiet=%v ends=%v, want %v %v", c.name, quiet, ends, c.quiet, c.ends)
		}
	}
	// The hour that does not exist: a range that ends at 02:30 on the spring-forward day must still end after it begins.
	now := time.Date(2027, 3, 28, 0, 30, 0, 0, ams)
	quiet, ends := Quiet(now, ams, "00:00", "02:30")
	if !quiet || !ends.After(now) || ends.Sub(now) > 3*time.Hour {
		t.Errorf("a range ending in the skipped hour: quiet=%v ends=%v", quiet, ends)
	}
	// Autumn's repeated hour: an instant in the second 02:30 is still quiet in 01:00-03:00.
	second := time.Date(2027, 10, 31, 1, 30, 0, 0, time.UTC) // 02:30 CET, after the clock went back
	if quiet, _ := Quiet(second, ams, "01:00", "03:00"); !quiet {
		t.Error("the repeated hour in autumn is not quiet")
	}
}

func TestALaterItemIsSentOnItsDueDay(t *testing.T) {
	// Tuesday 2027-01-12 12:00 UTC; the item is due Friday 2027-01-15.
	r := newRig(t, time.Date(2027, 1, 12, 12, 0, 0, 0, time.UTC), phoneSub(amsterdam, "23:00", "07:30"))
	r.engine.ScheduleDue(card("a", "Domein verlengen"), "2027-01-15")
	r.clock.advance(48 * time.Hour) // Thursday noon
	r.clock.advance(11 * time.Hour) // Thursday 23:00 UTC = 00:00 Friday local: due, but it is night
	if len(r.sender.messages()) != 0 {
		t.Fatal("a message came in the night")
	}
	r.clock.advance(8 * time.Hour) // Friday 07:00 UTC = 08:00 local
	msgs := r.sender.messages()
	if len(msgs) != 1 || msgs[0].Body != "Domein verlengen" {
		t.Fatalf("%+v", msgs)
	}
	r.clock.advance(7 * 24 * time.Hour)
	if len(r.sender.messages()) != 1 {
		t.Fatal("the due message was repeated")
	}
}

func TestADueDayThatHasComeIsOfferedAtOnceAndAnAnsweredOneNever(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.engine.ScheduleDue(card("a", "Vandaag"), "2027-01-13")
	r.clock.advance(DefaultWindow)
	if len(r.sender.messages()) != 1 {
		t.Fatal("an item due today was not sent")
	}
	r.engine.ScheduleDue(card("b", "Volgende week"), "2027-01-20")
	r.engine.Closed("b")
	r.clock.advance(10 * 24 * time.Hour)
	if len(r.sender.messages()) != 1 {
		t.Fatal("an item closed before its day was sent")
	}
	// Changing the day replaces the old one.
	r.engine.ScheduleDue(card("c", "Verzet"), "2027-02-01")
	r.engine.CancelDue("c")
	r.clock.advance(30 * 24 * time.Hour)
	if len(r.sender.messages()) != 1 {
		t.Fatal("a cancelled due day was sent")
	}
}

func TestNoLoopReadsAnythingWhileNothingHappens(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	if r.clock.pending() != 0 {
		t.Fatal("the engine starts timers of its own")
	}
	reads := 0
	c := card("a", "Een")
	c.StillOpen = func(context.Context) bool { reads++; return true }
	r.engine.Offer(c)
	if r.clock.pending() != 1 {
		t.Fatalf("one offer should schedule one timer, got %d", r.clock.pending())
	}
	r.clock.advance(DefaultWindow)
	r.clock.advance(30 * 24 * time.Hour)
	if reads != 1 || r.clock.pending() != 0 {
		t.Fatalf("reads %d, pending timers %d: something keeps running", reads, r.clock.pending())
	}
}

func TestASubscriptionThatIsGoneGetsNothing(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	r.engine.Offer(card("a", "Een"))
	r.sender.mu.Lock()
	r.sender.subs = nil // the push service said gone and the store dropped it
	r.sender.mu.Unlock()
	r.clock.advance(DefaultWindow)
	if len(r.sender.messages()) != 0 {
		t.Fatal("a message was sent to a removed subscription")
	}
}

func TestCardLinkEscapesItsParts(t *testing.T) {
	got := CardLink("item", "my project", "waiting.ses&1")
	if strings.ContainsAny(got, " ") || got != "?kaart=item&p=my+project&i=waiting.ses%261" {
		t.Fatalf("%s", got)
	}
}
