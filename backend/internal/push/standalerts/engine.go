package standalerts

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/push/webpush"
)

// Timer is a scheduled call that can be cancelled.
type Timer interface{ Stop() bool }

// Clock is time as the engine sees it, so a test can move it.
type Clock interface {
	Now() time.Time
	AfterFunc(d time.Duration, f func()) Timer
}

type realClock struct{}

func (realClock) Now() time.Time                            { return time.Now() }
func (realClock) AfterFunc(d time.Duration, f func()) Timer { return time.AfterFunc(d, f) }

// Deliverer is the sending side (*webpush.Service).
type Deliverer interface {
	Subscriptions() []webpush.Subscription
	Deliver(ctx context.Context, sub webpush.Subscription, n webpush.Notice) (webpush.Outcome, error)
}

const (
	// DefaultWindow is how long the first item waits for others to join it. Items
	// that arrive within it go out as one message.
	DefaultWindow = 45 * time.Second
	// viewingFor is how long a phone's "this card is open" stays true without being renewed.
	viewingFor = 2 * time.Minute
	// seenFor is how long a sent question is remembered; the entry ends earlier
	// when the item is answered or removed.
	seenFor = 7 * 24 * time.Hour
)

// Config builds an Engine.
type Config struct {
	Deliver Deliverer
	Clock   Clock
	Window  time.Duration
	// ProjectName is the display name of a project; it is read when a message
	// is built, not when an event arrives.
	ProjectName func(context.Context, domain.ProjectID) string
	// Badge is the number on the app icon: how many things wait on the owner.
	Badge func(context.Context) (int, error)
	Log   *slog.Logger
}

// Candidate is one thing that may deserve a message.
type Candidate struct {
	// Key names the question: one key, one message, however often it is offered.
	// The same question as a card and as a notification share a key.
	Key       string
	ProjectID domain.ProjectID
	// Title is the card's title, or empty to use the generic line.
	Title string
	// Target names what the phone shows for it; a phone that has it open is
	// not told about it.
	Target string
	// Open is the query string the notification opens ("?kaart=...").
	Open string
	// StillOpen is asked just before sending; false means it was answered.
	StillOpen func(context.Context) bool
	// Since is set for something that already existed when the daemon started
	// (when it arose). A phone that had everything settled after that time has
	// heard about it already, so it is not offered to that phone again.
	Since time.Time
	// Report, when set, is called once with what became of the offer: true as soon
	// as a phone got it (or had it open), false when no phone can and none will
	// (none set up, the phone is gone, or the push service refused it for good).
	// It runs on its own, never while the engine holds a lock.
	Report func(delivered bool)

	track *tracker
}

// tracker counts the phones a candidate is still waiting to reach.
type tracker struct {
	mu       sync.Mutex
	pending  int
	reported bool
	report   func(bool)
}

// resolve says one phone got the candidate or will not get it.
func (t *tracker) resolve(delivered bool) {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.pending--
	fire := !t.reported && (delivered || t.pending <= 0)
	if fire {
		t.reported = true
	}
	t.mu.Unlock()
	if fire {
		t.report(delivered)
	}
}

// resolveAll settles a list of candidates the same way.
func resolveAll(items []Candidate, delivered bool) {
	for _, c := range items {
		c.track.resolve(delivered)
	}
}

type queue struct {
	items []Candidate
	timer Timer
	// attempts counts the repeats of a send that failed for a reason that may pass.
	attempts int
}

// retryBackoff is how long to wait before each repeat of a failed send. After the
// last one the messages are dropped: the phone is then told about what still
// waits by the next message, and the app shows it all.
var retryBackoff = []time.Duration{time.Minute, 5 * time.Minute, 15 * time.Minute}

// maxRetryAfter caps what a push service may ask for in Retry-After.
const maxRetryAfter = 30 * time.Minute

type viewing struct {
	target string
	until  time.Time
}

// Engine applies the calm rules and sends through a Deliverer.
type Engine struct {
	cfg Config

	mu      sync.Mutex
	seen    map[string]time.Time
	queues  map[string]*queue
	viewing map[string]viewing
	due     map[string]Timer
}

// New builds an Engine.
func New(cfg Config) *Engine {
	if cfg.Clock == nil {
		cfg.Clock = realClock{}
	}
	if cfg.Window <= 0 {
		cfg.Window = DefaultWindow
	}
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Engine{cfg: cfg, seen: map[string]time.Time{}, queues: map[string]*queue{}, viewing: map[string]viewing{}, due: map[string]Timer{}}
}

// CardLink is the query string that opens one card in the phone app.
func CardLink(kind string, project domain.ProjectID, id string) string {
	return "?kaart=" + url.QueryEscape(kind) + "&p=" + url.QueryEscape(string(project)) + "&i=" + url.QueryEscape(id)
}

// Offer says that something may deserve a message. It returns at once: the
// message goes out after the bundling window, and not at all when the key was
// offered before and is still open, which is how an edit, a repeat and the
// card-and-notification pair of one question stay silent.
func (e *Engine) Offer(c Candidate) bool {
	offered, reached := e.offer(&c)
	if offered && reached == 0 && c.Report != nil {
		c.Report(false) // no phone is set up to hear it
	}
	return offered
}

// offer queues c for every phone and says how many it is waiting to reach.
func (e *Engine) offer(c *Candidate) (bool, int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.cfg.Clock.Now()
	for key, at := range e.seen {
		if now.Sub(at) > seenFor {
			delete(e.seen, key)
		}
	}
	if _, dup := e.seen[c.Key]; dup {
		return false, 0
	}
	e.seen[c.Key] = now
	subs := e.cfg.Deliver.Subscriptions()
	if c.Report != nil {
		c.track = &tracker{report: c.Report}
	}
	reached := 0
	for _, sub := range subs {
		// The owner opening the app counts as seeing the Stand, like a settled message.
		if !c.Since.IsZero() && !c.Since.After(heardUntil(sub)) {
			continue
		}
		q := e.queues[sub.ID]
		if q == nil {
			q = &queue{}
			e.queues[sub.ID] = q
		}
		q.items = append(q.items, *c)
		reached++
		if q.timer == nil {
			e.scheduleLocked(sub.ID, q, e.cfg.Window)
		}
	}
	if c.track != nil {
		c.track.pending = reached
	}
	return true, reached
}

// heardUntil is the time up to which a phone knows what waits: everything was
// settled by then, or the owner opened the app (which announces the phone again).
func heardUntil(sub webpush.Subscription) time.Time {
	if sub.UpdatedAt.After(sub.SettledAt) {
		return sub.UpdatedAt
	}
	return sub.SettledAt
}

func (e *Engine) scheduleLocked(id string, q *queue, d time.Duration) {
	q.timer = e.cfg.Clock.AfterFunc(d, func() { e.flush(id) })
}

// Closed says that a question is answered, dismissed, removed or resolved: it is
// taken out of every waiting message, and a later question with the same key is new.
func (e *Engine) Closed(key string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	// A due-day offer of the same item ("key|day") goes with it.
	mine := func(k string) bool { return k == key || strings.HasPrefix(k, key+"|") }
	for k := range e.seen {
		if mine(k) {
			delete(e.seen, k)
		}
	}
	for _, q := range e.queues {
		kept := q.items[:0]
		for _, c := range q.items {
			if !mine(c.Key) {
				kept = append(kept, c)
			}
		}
		clear(q.items[len(kept):])
		q.items = kept
	}
	e.cancelDueLocked(key)
}

func (e *Engine) cancelDueLocked(key string) {
	for dueKey, timer := range e.due {
		if strings.HasPrefix(dueKey, key+"|") {
			timer.Stop()
			delete(e.due, dueKey)
		}
	}
}

// SetViewing records which card a phone has open, or none when target is empty.
// The phone renews it while the card stays open; it lapses on its own.
func (e *Engine) SetViewing(subID, target string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if target == "" {
		delete(e.viewing, subID)
		return
	}
	e.viewing[subID] = viewing{target: target, until: e.cfg.Clock.Now().Add(viewingFor)}
}

// ScheduleDue offers c when its due day starts (00:00 in the phone's time zone),
// or at once when that day has come. Scheduling it again replaces the earlier
// one. The offer has its own key, so a card that was already sent for another
// reason is not sent twice for the same day.
func (e *Engine) ScheduleDue(c Candidate, day string) {
	key := c.Key + "|" + day
	dueCandidate := c
	dueCandidate.Key = key
	e.mu.Lock()
	dayHasCome := e.scheduleDueLocked(key, dueCandidate, day)
	e.mu.Unlock()
	if dayHasCome {
		e.Offer(dueCandidate)
	}
}

// ScheduleDueAhead is ScheduleDue for items that already existed when the daemon
// started: only a due day that is still to come is scheduled. A day that has
// started was announced by the run before (at its 00:00), and must not be again.
func (e *Engine) ScheduleDueAhead(c Candidate, day string) {
	key := c.Key + "|" + day
	dueCandidate := c
	dueCandidate.Key = key
	e.mu.Lock()
	e.scheduleDueLocked(key, dueCandidate, day)
	e.mu.Unlock()
}

// scheduleDueLocked sets the timer and reports that the day has come already.
func (e *Engine) scheduleDueLocked(key string, dueCandidate Candidate, day string) bool {
	if old, ok := e.due[key]; ok {
		old.Stop()
		delete(e.due, key)
	}
	due, err := time.Parse("2006-01-02", day)
	if err != nil {
		return false
	}
	loc := time.UTC
	if subs := e.cfg.Deliver.Subscriptions(); len(subs) > 0 {
		loc = subs[0].Location()
	}
	start := time.Date(due.Year(), due.Month(), due.Day(), 0, 0, 0, 0, loc)
	wait := start.Sub(e.cfg.Clock.Now())
	if wait <= 0 {
		return true
	}
	e.due[key] = e.cfg.Clock.AfterFunc(wait, func() {
		e.mu.Lock()
		delete(e.due, key)
		e.mu.Unlock()
		e.Offer(dueCandidate)
	})
	return false
}

// CancelDue drops the scheduled due-day offers of a key.
func (e *Engine) CancelDue(key string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.cancelDueLocked(key)
}

// flush sends what one subscription has waiting, or holds it until the quiet hours end.
func (e *Engine) flush(subID string) {
	ctx := context.Background()
	e.mu.Lock()
	q := e.queues[subID]
	if q == nil {
		e.mu.Unlock()
		return
	}
	q.timer = nil
	var sub webpush.Subscription
	found := false
	for _, s := range e.cfg.Deliver.Subscriptions() {
		if s.ID == subID {
			sub, found = s, true
		}
	}
	if !found {
		gone := q.items
		delete(e.queues, subID)
		delete(e.viewing, subID)
		e.mu.Unlock()
		resolveAll(gone, false) // the phone was removed: nobody is left to tell
		return
	}
	now := e.cfg.Clock.Now()
	if quiet, ends := Quiet(now, sub.Location(), sub.QuietFrom, sub.QuietTo); quiet {
		// Hold everything and send one message when the quiet hours end.
		e.scheduleLocked(subID, q, max(ends.Sub(now), time.Second))
		e.mu.Unlock()
		return
	}
	items := q.items
	q.items = nil
	view, viewed := e.viewing[subID]
	if viewed && !now.Before(view.until) {
		viewed = false
		delete(e.viewing, subID)
	}
	e.mu.Unlock()

	var open []Candidate
	for _, c := range items {
		if viewed && c.Target != "" && c.Target == view.target {
			c.track.resolve(true)
			continue // the owner is looking at it
		}
		if c.StillOpen != nil && !c.StillOpen(ctx) {
			c.track.resolve(true)
			continue // answered meanwhile
		}
		open = append(open, c)
	}
	if len(open) == 0 {
		// All of it was answered or on screen: nothing to send, and nothing left to announce.
		e.settle(subID, now)
		return
	}
	notice := e.notice(ctx, open)
	outcome, err := e.cfg.Deliver.Deliver(ctx, sub, notice)
	switch outcome {
	case webpush.Delivered:
		e.settle(subID, now)
		resolveAll(open, true)
	case webpush.Failed:
		e.cfg.Log.Warn("phone notification not sent", "err", err)
		e.retry(subID, open, err)
	default:
		// Gone: the subscription was removed; there is no one left to tell.
		e.cfg.Log.Info("phone notification dropped", "outcome", outcome)
		resolveAll(open, false)
	}
}

// retry puts messages whose send failed back, to be sent again after a
// bounded backoff (and after Retry-After when the push service asked for more).
// They merge with anything newer, and quiet hours and "still open" are checked
// again when the timer fires. A failure that cannot pass (the push service
// refused the message itself) is not repeated.
func (e *Engine) retry(subID string, open []Candidate, err error) {
	if !e.requeue(subID, open, err) {
		resolveAll(open, false)
	}
}

// requeue puts the messages back for another try, or says (false) that they are dropped.
func (e *Engine) requeue(subID string, open []Candidate, err error) bool {
	after, again := webpush.RetryPlan(err)
	e.mu.Lock()
	defer e.mu.Unlock()
	q := e.queues[subID]
	if q == nil {
		return false
	}
	if !again {
		q.attempts = 0
		e.cfg.Log.Warn("phone notification dropped: the push service will not accept it")
		return false
	}
	if q.attempts >= len(retryBackoff) {
		q.attempts = 0
		e.cfg.Log.Warn("phone notification dropped after repeated failures")
		return false
	}
	delay := max(retryBackoff[q.attempts], min(after, maxRetryAfter))
	q.attempts++
	q.items = append(append([]Candidate(nil), open...), q.items...)
	if q.timer != nil {
		q.timer.Stop()
	}
	e.scheduleLocked(subID, q, delay)
	return true
}

// settle records that everything waiting for a phone up to at was dealt with, so
// a restart does not announce it again. It needs a Deliverer that keeps it
// (the real service does).
func (e *Engine) settle(subID string, at time.Time) {
	e.mu.Lock()
	if q := e.queues[subID]; q != nil {
		q.attempts = 0
	}
	e.mu.Unlock()
	if s, ok := e.cfg.Deliver.(interface {
		MarkSettled(id string, at time.Time) error
	}); ok {
		if err := s.MarkSettled(subID, at); err != nil {
			e.cfg.Log.Warn("phone notification: cannot record what was sent", "err", err)
		}
	}
}

// notice words the message: the project and the card for one item, a count for several.
func (e *Engine) notice(ctx context.Context, open []Candidate) webpush.Notice {
	var n webpush.Notice
	if len(open) == 1 {
		c := open[0]
		n = webpush.Notice{Title: "Ayo", Body: c.Title, Open: c.Open, Tag: c.Key}
		if name := e.projectName(ctx, c.ProjectID); name != "" {
			n.Title = name
		}
		if n.Body == "" {
			n.Body = "Er wacht iets op je."
		}
	} else {
		n = webpush.Notice{Title: "Ayo", Body: fmt.Sprintf("%d dingen wachten op je", len(open)), Tag: "bundle"}
	}
	if e.cfg.Badge != nil {
		if count, err := e.cfg.Badge(ctx); err == nil {
			n.Badge = &count
		}
	}
	return n
}

func (e *Engine) projectName(ctx context.Context, id domain.ProjectID) string {
	if e.cfg.ProjectName == nil || id == "" {
		return ""
	}
	return e.cfg.ProjectName(ctx, id)
}
