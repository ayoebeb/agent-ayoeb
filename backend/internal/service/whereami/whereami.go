// Package whereami answers "where was I" when the owner opens a project after a few
// days away: one short line with the last work and the next step. Plain code builds it
// from names the owner knows (the title of a Stand card, the name of a chat, the state
// of its pull request); it never quotes a worker report, and no model is asked. The
// line is shown on screen to the owner only. It is never written to the Stand, so no
// agent can read it. It stays until the owner closes it or opens what it points at.
package whereami

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// AwayAfter is how long a project must have been left alone before the line shows.
const AwayAfter = 3 * 24 * time.Hour

const (
	maxTitle = 80
	// systemOwner owns the app's own Stand cards; they are not the owner's work.
	systemOwner domain.SessionID = "system"
)

// Store is what the line reads and keeps.
type Store interface {
	GetAssistantSettings(ctx context.Context) (domain.AssistantSettings, error)
	// GetProjectVisit gives when the project was last opened and for how many days away
	// the line that still waits for the owner was made (0: no line waits).
	GetProjectVisit(ctx context.Context, project domain.ProjectID) (at time.Time, pendingDays int, seen bool, err error)
	SaveProjectVisit(ctx context.Context, project domain.ProjectID, at time.Time, pendingDays int) error
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
}

// Cards gives the cards the Stand shows the owner. The line never points at a card the
// owner cannot see (one whose chat ended, or whose project is gone).
type Cards interface {
	Visible(ctx context.Context) ([]domain.StandItem, error)
}

// Sessions gives the project's most recent worker sessions, newest first.
type Sessions interface {
	Recent(ctx context.Context, project domain.ProjectID) ([]domain.Session, error)
}

// Target is what the line points at: a Stand card or a chat of the project.
type Target struct {
	// Kind is "card" or "session".
	Kind      string
	ProjectID domain.ProjectID
	ID        string
}

// Line is the one line shown when the owner comes back.
type Line struct {
	// Days is how many whole days the project was left alone.
	Days int
	// Text is the whole line in plain Dutch.
	Text string
	// Target is what a tap on the line opens.
	Target Target
}

// Service builds the line.
type Service struct {
	store    Store
	cards    Cards
	sessions Sessions
	now      func() time.Time
}

// New builds the service. A nil clock means time.Now.
func New(store Store, cards Cards, sessions Sessions, now func() time.Time) *Service {
	if now == nil {
		now = time.Now
	}
	return &Service{store: store, cards: cards, sessions: sessions, now: now}
}

// Visit answers the owner looking at a project. opened says the owner really opened
// it (a click, a key) as opposed to the app coming back on its own; only that counts
// as a visit. A line that waits is shown again on every look until it is closed. A new
// line is made only on an opened project left alone for three days or more, and only
// when there is something to say. It returns nil otherwise, and always while the
// assistant is off (nothing is recorded then).
func (s *Service) Visit(ctx context.Context, project domain.ProjectID, opened bool) (*Line, error) {
	settings, err := s.store.GetAssistantSettings(ctx)
	if err != nil || !settings.Enabled {
		return nil, err
	}
	if _, found, err := s.store.GetProject(ctx, string(project)); err != nil || !found {
		return nil, err
	}
	now := s.now()
	last, pending, seen, err := s.store.GetProjectVisit(ctx, project)
	if err != nil {
		return nil, err
	}
	if pending > 0 {
		line, err := s.build(ctx, project, pending, now)
		if err != nil {
			return nil, err
		}
		if line == nil { // nothing is left to say: the line goes away
			return nil, s.store.SaveProjectVisit(ctx, project, last, 0)
		}
		if opened {
			err = s.store.SaveProjectVisit(ctx, project, now, pending)
		}
		return line, err
	}
	if !opened {
		return nil, nil
	}
	var line *Line
	if seen && now.Sub(last) >= AwayAfter {
		if line, err = s.build(ctx, project, int(now.Sub(last)/(24*time.Hour)), now); err != nil {
			return nil, err
		}
	}
	days := 0
	if line != nil {
		days = line.Days
	}
	return line, s.store.SaveProjectVisit(ctx, project, now, days)
}

// Close is the owner closing the line or opening what it points at: it is gone.
func (s *Service) Close(ctx context.Context, project domain.ProjectID) error {
	settings, err := s.store.GetAssistantSettings(ctx)
	if err != nil || !settings.Enabled {
		return err
	}
	last, pending, seen, err := s.store.GetProjectVisit(ctx, project)
	if err != nil || !seen || pending == 0 {
		return err
	}
	return s.store.SaveProjectVisit(ctx, project, last, 0)
}

func (s *Service) build(ctx context.Context, project domain.ProjectID, days int, now time.Time) (*Line, error) {
	items, err := s.cards.Visible(ctx)
	if err != nil {
		return nil, err
	}
	var recent []domain.Session
	if s.sessions != nil {
		if recent, err = s.sessions.Recent(ctx, project); err != nil {
			return nil, err
		}
	}
	next, nextTarget := nextStep(items, recent, project, now)
	work, workTarget := lastWork(items, recent, project, now, nextTarget)
	if work == "" && next == "" {
		return nil, nil
	}
	target := nextTarget
	if target.ID == "" {
		target = workTarget
	}
	parts := []string{fmt.Sprintf("Je was %d dagen weg.", days)}
	if work != "" {
		parts = append(parts, "Laatste werk: "+work+".")
	}
	if next != "" {
		parts = append(parts, "Nu: "+next+".")
	}
	return &Line{Days: days, Text: strings.Join(parts, " "), Target: target}, nil
}

// lastWork names where the project stopped: the newest chat by its name and when it
// stopped; only without a chat the newest work card by its title. An information card
// or one set aside for later is not work ("De back-up is gelukt"). What the next step
// already points at is not named twice.
func lastWork(items []domain.StandItem, recent []domain.Session, project domain.ProjectID, now time.Time, skip Target) (string, Target) {
	var chat *domain.Session
	for i := range recent {
		if short(recent[i].DisplayName) == "" || (skip.Kind == "session" && skip.ID == string(recent[i].ID)) {
			continue
		}
		if chat == nil || recent[i].LastEventAt().After(chat.LastEventAt()) {
			chat = &recent[i]
		}
	}
	if chat != nil {
		return short(chat.DisplayName) + ", " + when(chat.LastEventAt(), now), Target{Kind: "session", ProjectID: project, ID: string(chat.ID)}
	}
	var card *domain.StandItem
	for i := range items {
		it := &items[i]
		if it.ProjectID != project || it.SessionID == systemOwner || short(it.Title) == "" || (skip.Kind == "card" && skip.ID == it.ID) {
			continue
		}
		if c := it.EffectiveCategory(); c == domain.StandCategoryInfo || c == domain.StandCategoryLater {
			continue
		}
		if card == nil || it.UpdatedAt.After(card.UpdatedAt) {
			card = it
		}
	}
	if card != nil {
		return short(card.Title), Target{Kind: "card", ProjectID: project, ID: card.ID}
	}
	return "", Target{}
}

// nextStep is what waits on the owner, most urgent first: a card that waits on them,
// then a chat whose pull request needs a move or that asked for something. It names
// the chat, never a pull request number.
func nextStep(items []domain.StandItem, recent []domain.Session, project domain.ProjectID, now time.Time) (string, Target) {
	if card, more := waitingCard(items, project, now); card != nil {
		text := "beantwoord “" + short(card.Title) + "”"
		if more > 0 {
			text += fmt.Sprintf(" (en nog %d)", more)
		}
		return text, Target{Kind: "card", ProjectID: project, ID: card.ID}
	}
	for _, sess := range recent {
		name := short(sess.DisplayName)
		if name == "" {
			continue
		}
		target := Target{Kind: "session", ProjectID: project, ID: string(sess.ID)}
		switch sess.Status {
		case domain.StatusCIFailed:
			return "de tests van “" + name + "” geven een fout", target
		case domain.StatusChangesRequested:
			return "“" + name + "” wacht op aanpassingen na de review", target
		case domain.StatusNeedsInput:
			return "“" + name + "” wacht op jou", target
		case domain.StatusMergeable, domain.StatusApproved:
			return "“" + name + "” is klaar om samen te voegen; jij beslist", target
		}
	}
	return "", Target{}
}

// waitingCard is the oldest card of the project that waits on the owner and is not
// set aside for a later day, and how many more there are.
func waitingCard(items []domain.StandItem, project domain.ProjectID, now time.Time) (*domain.StandItem, int) {
	today := now.In(time.Local).Format(time.DateOnly)
	var first *domain.StandItem
	count := 0
	for i := range items {
		it := &items[i]
		if it.ProjectID != project || it.Group != domain.StandGroupYou || !it.StillWaits() || it.SessionID == systemOwner ||
			it.EffectiveCategory() == domain.StandCategoryInfo || it.Due > today || short(it.Title) == "" {
			continue
		}
		count++
		if first == nil || it.CreatedAt.Before(first.CreatedAt) {
			first = it
		}
	}
	if first == nil {
		return nil, 0
	}
	return first, count - 1
}

// when says how long ago something stopped, in plain words.
func when(at, now time.Time) string {
	days := int(now.Sub(at) / (24 * time.Hour))
	switch {
	case days <= 0:
		return "vandaag gestopt"
	case days == 1:
		return "gisteren gestopt"
	default:
		return fmt.Sprintf("%d dagen geleden gestopt", days)
	}
}

func short(text string) string {
	text = strings.Join(strings.Fields(text), " ")
	if utf8.RuneCountInString(text) > maxTitle {
		return string([]rune(text)[:maxTitle-1]) + "…"
	}
	return text
}
