// Package morning builds the morning card and the weekly "Oude kaarten opruimen?"
// proposal of the personal assistant. It is plain code: no model is asked for
// anything, so it costs no run and never depends on the plan limit. Every line on
// the card is a thing that waits on the owner and opens that card; the words are
// fixed text, and nothing from a card's detail or from a mail's subject is copied.
package morning

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

// The two cards, and the words on their buttons.
const (
	CardID        = "ochtend"
	CleanupCardID = "oude-kaarten"

	LessOfThis  = "Minder hiervan"
	WalkThrough = "Loop ze door"
	CleanupYes  = "Ja, opruimen"
	CleanupNo   = "Nee, laat staan"
)

// Limits that keep the card short and the day calm.
const (
	maxLines         = 3
	maxMailLines     = 3
	maxNoticesPerDay = 3
	maxCleanupShown  = 8
	cleanupAge       = 14 * 24 * time.Hour
	tickEvery        = 30 * time.Second
)

// Store is what the morning card reads and keeps.
type Store interface {
	GetAssistantSettings(ctx context.Context) (domain.AssistantSettings, error)
	GetAssistantMorning(ctx context.Context) (domain.AssistantMorning, error)
	SaveAssistantMorning(ctx context.Context, m domain.AssistantMorning) error
}

// Stand is where the cards go.
type Stand interface {
	// Visible lists the cards the Stand shows the owner. Cards of chats that ended, and
	// of projects that are gone, are not on it, and so not on the morning card.
	Visible(ctx context.Context) ([]domain.StandItem, error)
	SetSystem(ctx context.Context, in stand.SystemInput) (domain.StandItem, stand.SetOutcome, error)
	RemoveNotice(ctx context.Context, id string) error
	Dismiss(ctx context.Context, project domain.ProjectID, id, revision string) error
}

// Mail gives the second part of the card. It is nil, or reports not connected, when
// mail is off.
type Mail interface {
	Connected(ctx context.Context) bool
	KeptUpdates(ctx context.Context, since time.Time) ([]domain.MailKept, error)
}

// Deps configures a Service.
type Deps struct {
	Store Store
	Stand Stand
	Mail  Mail
	// Notify offers the one calm notice to the phone engine. report says whether a phone
	// was told (false when no phone is registered); it may come later than the call.
	Notify func(key, title string, report func(delivered bool))
	// ProjectName is the display name of a project, or empty.
	ProjectName func(ctx context.Context, id domain.ProjectID) string
	Clock       func() time.Time
	Log         *slog.Logger
}

// Service is the morning card.
type Service struct {
	store   Store
	stand   Stand
	mail    Mail
	notify  func(key, title string, report func(delivered bool))
	counter sync.Mutex
	name    func(ctx context.Context, id domain.ProjectID) string
	now     func() time.Time
	log     *slog.Logger

	mu sync.Mutex
}

// New builds the service.
func New(d Deps) *Service {
	if d.Clock == nil {
		d.Clock = time.Now
	}
	if d.Log == nil {
		d.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &Service{store: d.Store, stand: d.Stand, mail: d.Mail, notify: d.Notify, name: d.ProjectName, now: d.Clock, log: d.Log}
}

// Run looks at the clock now and then, until ctx ends. A timer that fires at one
// instant would miss a PC that was asleep; looking again and again does not.
func (s *Service) Run(ctx context.Context) {
	t := time.NewTicker(tickEvery)
	defer t.Stop()
	s.Tick(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.Tick(ctx)
		}
	}
}

// ErrInvalid marks a setting the owner sent that cannot be used.
var ErrInvalid = errors.New("invalid morning setting")

// Settings is what the owner can see and change.
type Settings struct {
	// Time is the local time of day ("08:00"); empty means the morning card is off.
	Time string
	// Level is how often it comes: see domain.MorningEveryDay and the others.
	Level int
}

// Settings returns the owner's settings for the morning card.
func (s *Service) Settings(ctx context.Context) (Settings, error) {
	m, err := s.store.GetAssistantMorning(ctx)
	return Settings{Time: m.Time, Level: m.Level}, err
}

// Update changes the time (empty turns the card off) and/or how often it comes. The
// owner can always take "Minder hiervan" back here.
func (s *Service) Update(ctx context.Context, timeOfDay *string, level *int) (Settings, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, err := s.store.GetAssistantMorning(ctx)
	if err != nil {
		return Settings{}, err
	}
	if timeOfDay != nil {
		if *timeOfDay != "" {
			if _, err := time.Parse("15:04", *timeOfDay); err != nil {
				return Settings{}, fmt.Errorf("%w: a time of day is written HH:MM", ErrInvalid)
			}
		}
		m.Time = *timeOfDay
	}
	if level != nil {
		if *level < domain.MorningEveryDay || *level > domain.MorningStopped {
			return Settings{}, fmt.Errorf("%w: unknown level", ErrInvalid)
		}
		m.Level = *level
		if *level == domain.MorningEveryDay {
			m.LastDay = "" // back to every day: today counts again
		}
	}
	if err := s.save(ctx, m); err != nil {
		return Settings{}, err
	}
	return Settings{Time: m.Time, Level: m.Level}, nil
}

// save keeps the state. The count of notices is only ever changed by the notice itself
// (see pushOnce), so a save made from an older read must not take it back: the count is
// carried over from what is stored now, under the same lock the notice takes.
func (s *Service) save(ctx context.Context, m domain.AssistantMorning) error {
	s.counter.Lock()
	defer s.counter.Unlock()
	if fresh, err := s.store.GetAssistantMorning(ctx); err == nil {
		m.NoticesDay, m.NoticesCount = fresh.NoticesDay, fresh.NoticesCount
	}
	return s.store.SaveAssistantMorning(ctx, m)
}

func dayOf(t time.Time) string { return t.In(time.Local).Format(time.DateOnly) }

// window is when the card may come today: from the set time until noon, or an hour
// after a set time that is itself past noon. A PC that was asleep at the set time
// gives the card when it wakes, in that window, once.
func window(now time.Time, at string) (from, until time.Time, ok bool) {
	t, err := time.ParseInLocation("15:04", at, time.Local)
	if err != nil {
		return time.Time{}, time.Time{}, false
	}
	y, mo, d := now.In(time.Local).Date()
	from = time.Date(y, mo, d, t.Hour(), t.Minute(), 0, 0, time.Local)
	noon := time.Date(y, mo, d, 12, 0, 0, 0, time.Local)
	until = from.Add(time.Hour)
	if noon.After(until) {
		until = noon
	}
	return from, until, true
}

// Tick does what is due now: the morning card and, on Monday, the weekly proposal.
// It does nothing while the assistant is off.
func (s *Service) Tick(ctx context.Context) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, err := s.store.GetAssistantSettings(ctx)
	if err != nil || !st.Enabled {
		return
	}
	m, err := s.store.GetAssistantMorning(ctx)
	if err != nil || m.Time == "" || m.Level == domain.MorningStopped {
		return
	}
	now := s.now()
	from, until, ok := window(now, m.Time)
	if !ok || now.Before(from) || now.After(until) {
		return
	}
	today := dayOf(now)
	if m.LastDay != today && everyOtherDayAllows(m, today) {
		m.LastDay = today
		if err := s.save(ctx, m); err != nil {
			s.log.Warn("morning: record the day", "err", err)
			return
		}
		if err := s.morning(ctx, now); err != nil {
			s.log.Warn("morning: build the card", "err", err)
		}
		// The notice may have counted itself: read the state again before going on.
		if fresh, err := s.store.GetAssistantMorning(ctx); err == nil {
			m = fresh
		}
	}
	if now.In(time.Local).Weekday() == time.Monday && m.WeeklyDay != today {
		m.WeeklyDay = today
		if err := s.save(ctx, m); err != nil {
			s.log.Warn("morning: record the week", "err", err)
			return
		}
		if err := s.proposeCleanup(ctx, &m, now); err != nil {
			s.log.Warn("morning: build the proposal", "err", err)
		}
	}
}

// everyOtherDayAllows says whether a level "every other day" may come today: two days
// after the last time at the earliest.
func everyOtherDayAllows(m domain.AssistantMorning, today string) bool {
	if m.Level != domain.MorningEveryOtherDay || m.LastDay == "" {
		return true
	}
	last, err1 := time.Parse(time.DateOnly, m.LastDay)
	now, err2 := time.Parse(time.DateOnly, today)
	return err1 != nil || err2 != nil || now.Sub(last) >= 48*time.Hour
}

// waitsOnOwner lists the stored cards that wait on the owner, the ones due today
// first, then the oldest. A card that waits on someone else, an information card,
// and one set aside for a later day are not on the list.
func (s *Service) waitsOnOwner(ctx context.Context, now time.Time) ([]domain.StandItem, error) {
	items, err := s.stand.Visible(ctx)
	if err != nil {
		return nil, err
	}
	today := dayOf(now)
	var out []domain.StandItem
	for _, it := range items {
		if it.Group != domain.StandGroupYou || !it.StillWaits() || it.SessionID == "system" {
			continue
		}
		switch it.EffectiveCategory() {
		case domain.StandCategoryInfo:
			continue
		case domain.StandCategoryLater:
			if it.Due == "" || it.Due > today {
				continue
			}
		}
		if it.Due > today {
			continue
		}
		out = append(out, it)
	}
	sort.SliceStable(out, func(i, j int) bool {
		di, dj := out[i].Due == today, out[j].Due == today
		if di != dj {
			return di
		}
		return out[i].CreatedAt.Before(out[j].CreatedAt)
	})
	return out, nil
}

func (s *Service) projectName(ctx context.Context, id domain.ProjectID) string {
	if id == domain.AssistantProjectID {
		return domain.AssistantDisplayName
	}
	if s.name == nil {
		return ""
	}
	return s.name(ctx, id)
}

// lineText is one line: the project and the card's title, short.
func (s *Service) lineText(ctx context.Context, it domain.StandItem) string {
	text := strings.Join(strings.Fields(it.Title), " ")
	if name := s.projectName(ctx, it.ProjectID); name != "" {
		text = name + ": " + text
	}
	if utf8.RuneCountInString(text) > stand.MaxOptionRunes {
		text = string([]rune(text)[:stand.MaxOptionRunes-1]) + "…"
	}
	return text
}

// morning builds today's card, or takes yesterday's off when there is nothing to say.
func (s *Service) morning(ctx context.Context, now time.Time) error {
	waiting, err := s.waitsOnOwner(ctx, now)
	if err != nil {
		return err
	}
	var options []domain.StandOption
	seen := map[string]bool{}
	total := 0
	for _, it := range waiting {
		text := s.lineText(ctx, it)
		// A card whose title is the same as a fixed button would look like that button.
		if isFixedLabel(text) || isFixedLabel(it.Title) || seen[strings.ToLower(text)] {
			continue
		}
		seen[strings.ToLower(text)] = true
		total++
		if len(options) < maxLines {
			options = append(options, domain.StandOption{Label: text, OpenProject: it.ProjectID, OpenItem: it.ID})
		}
	}
	lines := len(options)
	mailLines := s.mailLines(ctx, now)
	if lines == 0 && len(mailLines) == 0 {
		// Nothing to say: no card and no message, and no stale card from yesterday.
		return s.stand.RemoveNotice(ctx, CardID)
	}
	if lines > 0 {
		options = append(options, domain.StandOption{Label: WalkThrough, Deck: true})
	}
	options = append(options, domain.StandOption{Label: LessOfThis})

	var detail []string
	if lines > 0 {
		detail = append(detail, "Tik op een regel om die kaart te openen.")
	}
	if more := total - lines; more > 0 {
		detail = append(detail, fmt.Sprintf("En nog %d andere.", more))
	}
	if len(mailLines) > 0 {
		detail = append(detail, "Post van gisteren:")
		for _, l := range mailLines {
			detail = append(detail, "- "+l)
		}
	}
	const title = "Goedemorgen"
	var push string
	switch {
	case total == 1:
		push = "Goedemorgen. Eén ding wacht op je."
	case total > 1:
		push = fmt.Sprintf("Goedemorgen. %d dingen wachten op je.", total)
	default:
		push = "Goedemorgen. Er kwam gisteren post binnen."
	}
	if _, _, err := s.stand.SetSystem(ctx, stand.SystemInput{ID: CardID, Category: domain.StandCategoryInfo, Title: title, Detail: strings.Join(detail, "\n"), Options: options}); err != nil {
		return err
	}
	s.pushOnce(ctx, now, push)
	return nil
}

// isFixedLabel says whether text is the same as one of the card's own buttons.
func isFixedLabel(text string) bool {
	text = strings.TrimSpace(text)
	for _, label := range []string{WalkThrough, LessOfThis, CleanupYes, CleanupNo} {
		if strings.EqualFold(text, label) {
			return true
		}
	}
	return false
}

// pushOnce offers the calm notice, at most three unrequested notices a day. Only a
// notice that a phone was told about is counted: with no phone registered nothing was
// sent, so nothing is used up.
func (s *Service) pushOnce(ctx context.Context, now time.Time, title string) {
	if s.notify == nil {
		return
	}
	today := dayOf(now)
	m, err := s.store.GetAssistantMorning(ctx)
	if err != nil {
		return
	}
	if m.NoticesDay == today && m.NoticesCount >= maxNoticesPerDay {
		return
	}
	s.notify("morning:"+today, title, func(delivered bool) {
		if !delivered {
			return
		}
		s.counter.Lock()
		defer s.counter.Unlock()
		fresh, err := s.store.GetAssistantMorning(context.WithoutCancel(ctx))
		if err != nil {
			return
		}
		if fresh.NoticesDay != today {
			fresh.NoticesDay, fresh.NoticesCount = today, 0
		}
		fresh.NoticesCount++
		if err := s.store.SaveAssistantMorning(context.WithoutCancel(ctx), fresh); err != nil {
			s.log.Warn("morning: count the notice", "err", err)
		}
	})
}

// mailLines are up to three senders of invoices, orders or deliveries of the last
// day, when mail is on. The subject stays out: it is text from outside, and the
// Stand can be read by agents. Codes and bank mail are left out, as in the mail
// filter.
func (s *Service) mailLines(ctx context.Context, now time.Time) []string {
	if s.mail == nil || !s.mail.Connected(ctx) {
		return nil
	}
	// One reading by the assistant before the card (when the owner allowed it); it
	// has a short time and never holds the card up for long.
	if p, ok := s.mail.(interface{ Prepare(context.Context) }); ok {
		pc, cancel := context.WithTimeout(ctx, 90*time.Second)
		p.Prepare(pc)
		cancel()
	}
	kept, err := s.mail.KeptUpdates(ctx, now.Add(-24*time.Hour))
	if err != nil {
		s.log.Warn("morning: read the kept mail", "err", err)
		return nil
	}
	var out []string
	seen := map[string]bool{}
	for _, k := range kept {
		sender := strings.Join(strings.Fields(k.Sender), " ")
		if sender == "" || seen[strings.ToLower(sender)] || quietMail(k) {
			continue
		}
		seen[strings.ToLower(sender)] = true
		out = append(out, sender)
		if len(out) == maxMailLines {
			break
		}
	}
	return out
}

// quietWords mark a mail that is never put on a card: sign-in and verification
// codes, and anything from a bank.
var quietWords = []string{
	"bank", "iban", "pincode", "verification", "verificatie", "bevestigingscode", "inlogcode", "one-time", "eenmalig",
	"security code", "beveiligingscode", "password", "wachtwoord", "otp", "2fa", "two-factor", "tweestaps",
}

func quietMail(k domain.MailKept) bool {
	text := strings.ToLower(k.Sender + " " + k.Subject)
	for _, w := range quietWords {
		if strings.Contains(text, w) {
			return true
		}
	}
	return false
}

// oldCards are the cards that nobody waits on any more and that are older than two
// weeks: answered ones, and information. Never a card that waits on someone, never
// a card set aside for a later day, never the app's own cards.
func (s *Service) oldCards(ctx context.Context, now time.Time) ([]domain.StandItem, error) {
	items, err := s.stand.Visible(ctx)
	if err != nil {
		return nil, err
	}
	today := dayOf(now)
	var out []domain.StandItem
	for _, it := range items {
		if it.SessionID == "system" || it.Group != domain.StandGroupYou || it.Due > today {
			continue
		}
		done := it.Answered() && !it.Unconfirmed
		info := it.EffectiveCategory() == domain.StandCategoryInfo && !it.Answered()
		if !done && !info {
			continue
		}
		stamp := it.UpdatedAt
		if done && it.AnsweredAt.After(stamp) {
			stamp = it.AnsweredAt
		}
		if now.Sub(stamp) < cleanupAge {
			continue
		}
		out = append(out, it)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].UpdatedAt.Before(out[j].UpdatedAt) })
	return out, nil
}

// proposeCleanup puts the weekly "Oude kaarten opruimen?" card, listing the titles it
// would dismiss. Nothing is dismissed until the owner says yes.
func (s *Service) proposeCleanup(ctx context.Context, m *domain.AssistantMorning, now time.Time) error {
	old, err := s.oldCards(ctx, now)
	if err != nil {
		return err
	}
	if len(old) == 0 {
		m.Cleanup = nil
		if err := s.save(ctx, *m); err != nil {
			return err
		}
		return s.stand.RemoveNotice(ctx, CleanupCardID)
	}
	shown := old
	if len(shown) > maxCleanupShown {
		shown = shown[:maxCleanupShown]
	}
	m.Cleanup = nil
	lines := []string{"Deze kaarten zijn ouder dan 14 dagen en niemand wacht erop:"}
	for _, it := range shown {
		m.Cleanup = append(m.Cleanup, domain.MorningCleanupCard{Project: it.ProjectID, ID: it.ID, Revision: it.Revision, Title: s.lineText(ctx, it)})
		lines = append(lines, "- "+s.lineText(ctx, it))
	}
	if extra := len(old) - len(shown); extra > 0 {
		lines = append(lines, fmt.Sprintf("En nog %d andere; die komen de volgende keer.", extra))
	}
	lines = append(lines, "Alleen deze kaarten gaan weg, en alleen als ze nog zo zijn als hier getoond.")
	if err := s.save(ctx, *m); err != nil {
		return err
	}
	_, _, err = s.stand.SetSystem(ctx, stand.SystemInput{ID: CleanupCardID, Category: domain.StandCategoryInfo, Title: "Oude kaarten opruimen?", Detail: strings.Join(lines, "\n"),
		Options: []domain.StandOption{{Label: CleanupYes}, {Label: CleanupNo}}})
	return err
}

// SystemAnswered acts on an answer to one of the two cards.
func (s *Service) SystemAnswered(ctx context.Context, item domain.StandItem, answer string) {
	if item.ProjectID != domain.AssistantProjectID {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	m, err := s.store.GetAssistantMorning(ctx)
	if err != nil {
		s.log.Warn("morning: read the state for an answer", "err", err)
		return
	}
	switch {
	case item.ID == CardID && answer == LessOfThis:
		// One step down: every day, every other day, stopped. Settings takes it back.
		if m.Level < domain.MorningStopped {
			m.Level++
		}
		if err := s.save(ctx, m); err != nil {
			s.log.Warn("morning: remember less of this", "err", err)
		}
	case item.ID == CleanupCardID && answer == CleanupYes:
		gone := 0
		for _, c := range m.Cleanup {
			// Only the version that was shown goes; a changed card refuses and stays.
			if err := s.stand.Dismiss(ctx, c.Project, c.ID, c.Revision); err == nil {
				gone++
			}
		}
		s.log.Info("morning: old cards cleared", "shown", len(m.Cleanup), "dismissed", gone)
		m.Cleanup = nil
		if err := s.save(ctx, m); err != nil {
			s.log.Warn("morning: forget the proposal", "err", err)
		}
	case item.ID == CleanupCardID:
		m.Cleanup = nil
		if err := s.save(ctx, m); err != nil {
			s.log.Warn("morning: forget the proposal", "err", err)
		}
	}
}
