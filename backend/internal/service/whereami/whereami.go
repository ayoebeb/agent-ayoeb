// Package whereami answers "where was I" when the owner opens a project after a few
// days away: one short line with where it stopped and the next step. Plain code builds
// it from facts Ayo already keeps (worker reports, the Stand, the sessions and their
// pull requests); no model is asked and no run is used. The line is shown on screen to
// the owner only. It is never written to the Stand, so no agent can read it.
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
	maxNote  = 140
	maxTitle = 80
)

// Store is what the line reads and keeps.
type Store interface {
	GetAssistantSettings(ctx context.Context) (domain.AssistantSettings, error)
	GetProjectVisit(ctx context.Context, project domain.ProjectID) (time.Time, bool, error)
	SaveProjectVisit(ctx context.Context, project domain.ProjectID, at time.Time) error
	ListReportsByProject(ctx context.Context, id domain.ProjectID) ([]domain.ReportRecord, error)
	ListStandItems(ctx context.Context) ([]domain.StandItem, error)
}

// Sessions gives the project's most recent worker sessions, newest first.
type Sessions interface {
	Recent(ctx context.Context, project domain.ProjectID) ([]domain.Session, error)
}

// Line is the one line shown when the owner comes back.
type Line struct {
	// Days is how many whole days the project was left alone.
	Days int
	// Text is the whole line in plain Dutch.
	Text string
}

// Service builds the line.
type Service struct {
	store    Store
	sessions Sessions
	now      func() time.Time
}

// New builds the service. A nil clock means time.Now.
func New(store Store, sessions Sessions, now func() time.Time) *Service {
	if now == nil {
		now = time.Now
	}
	return &Service{store: store, sessions: sessions, now: now}
}

// Visit records that the owner opened the project and returns the line when the
// project was left alone for three days or more. It returns nil for a first visit, a
// short absence, a project without facts, or while the assistant is off (nothing is
// recorded then).
func (s *Service) Visit(ctx context.Context, project domain.ProjectID) (*Line, error) {
	settings, err := s.store.GetAssistantSettings(ctx)
	if err != nil || !settings.Enabled {
		return nil, err
	}
	now := s.now()
	last, seen, err := s.store.GetProjectVisit(ctx, project)
	if err != nil {
		return nil, err
	}
	if err := s.store.SaveProjectVisit(ctx, project, now); err != nil {
		return nil, err
	}
	if !seen || now.Sub(last) < AwayAfter {
		return nil, nil
	}
	stopped, next, err := s.facts(ctx, project, now)
	if err != nil || (stopped == "" && next == "") {
		return nil, err
	}
	days := int(now.Sub(last) / (24 * time.Hour))
	parts := []string{fmt.Sprintf("Je was %d dagen weg.", days)}
	if stopped != "" {
		parts = append(parts, stopped)
	}
	if next != "" {
		parts = append(parts, "Volgende stap: "+next)
	}
	return &Line{Days: days, Text: strings.Join(parts, " ")}, nil
}

func (s *Service) facts(ctx context.Context, project domain.ProjectID, now time.Time) (stopped, next string, err error) {
	reports, err := s.store.ListReportsByProject(ctx, project)
	if err != nil {
		return "", "", err
	}
	items, err := s.store.ListStandItems(ctx)
	if err != nil {
		return "", "", err
	}
	var recent []domain.Session
	if s.sessions != nil {
		if recent, err = s.sessions.Recent(ctx, project); err != nil {
			return "", "", err
		}
	}

	var last *domain.ReportRecord
	for i := range reports {
		if strings.TrimSpace(reports[i].Note) == "" {
			continue
		}
		if last == nil || reports[i].CreatedAt.After(last.CreatedAt) {
			last = &reports[i]
		}
	}
	if last != nil {
		if note := oneSentence(last.Note, maxNote); note != "" {
			stopped = "Laatste stand: " + note
		}
	}
	if stopped == "" && len(recent) > 0 {
		if name := short(recent[0].DisplayName, maxTitle); name != "" {
			stopped = "Laatst bezig met: " + name + "."
		}
	}

	// The next step, most urgent first: a card that waits on the owner, then a pull
	// request that needs a move, then a worker that asked for something.
	if title, more := waitingCard(items, project, now); title != "" {
		next = "beantwoord “" + title + "”"
		if more > 0 {
			next += fmt.Sprintf(" (en nog %d)", more)
		}
		return stopped, next + ".", nil
	}
	for _, sess := range recent {
		name := short(sess.DisplayName, maxTitle)
		if name == "" {
			continue
		}
		switch sess.Status {
		case domain.StatusCIFailed:
			return stopped, "de tests van “" + name + "” falen.", nil
		case domain.StatusChangesRequested:
			return stopped, "“" + name + "” wacht op aanpassingen na de review.", nil
		case domain.StatusNeedsInput:
			return stopped, "“" + name + "” wacht op jou.", nil
		case domain.StatusMergeable, domain.StatusApproved:
			return stopped, "“" + name + "” staat klaar; jij beslist over samenvoegen.", nil
		}
	}
	if last != nil && (last.State == domain.ReportNeedsInput || last.State == domain.ReportStuck) {
		return stopped, "kijk wat de werker nodig heeft.", nil
	}
	return stopped, "", nil
}

// waitingCard is the title of the oldest card of the project that waits on the owner
// and is not set aside for a later day, and how many more there are.
func waitingCard(items []domain.StandItem, project domain.ProjectID, now time.Time) (string, int) {
	today := now.In(time.Local).Format(time.DateOnly)
	var first *domain.StandItem
	count := 0
	for i := range items {
		it := &items[i]
		if it.ProjectID != project || it.Group != domain.StandGroupYou || !it.StillWaits() || it.SessionID == "system" ||
			it.EffectiveCategory() == domain.StandCategoryInfo || it.Due > today {
			continue
		}
		count++
		if first == nil || it.CreatedAt.Before(first.CreatedAt) {
			first = it
		}
	}
	if first == nil {
		return "", 0
	}
	return short(first.Title, maxTitle), count - 1
}

// oneSentence cuts text to its first sentence (or line) and to a short length.
func oneSentence(text string, limit int) string {
	text = strings.Join(strings.Fields(text), " ")
	if i := strings.IndexAny(text, ".!?"); i > 0 && i < len(text)-1 {
		text = text[:i+1]
	}
	text = short(text, limit)
	if text != "" && !strings.HasSuffix(text, "…") && !strings.ContainsAny(text[len(text)-1:], ".!?") {
		text += "."
	}
	return text
}

func short(text string, limit int) string {
	text = strings.Join(strings.Fields(text), " ")
	if utf8.RuneCountInString(text) > limit {
		return string([]rune(text)[:limit-1]) + "…"
	}
	return text
}
