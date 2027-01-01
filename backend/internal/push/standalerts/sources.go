package standalerts

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// StandStore reads one stored Stand item (*store.Store).
type StandStore interface {
	GetStandItem(ctx context.Context, project domain.ProjectID, id string) (domain.StandItem, bool, error)
}

// Keys. One question is one key, whichever way it reaches us: the orchestrator's
// question is both a Stand card ("waiting.<session>") and a notification.
func itemKey(project domain.ProjectID, id string) string {
	if domain.IsStandQuestionID(id) {
		return "q:" + strings.TrimPrefix(id, domain.StandQuestionIDPrefix)
	}
	return "item:" + string(project) + "/" + id
}

// StandWatcher turns changes of stored Stand items into offers. It implements
// stand.Observer; the Stand service calls it when an item is written or closed.
type StandWatcher struct {
	engine *Engine
	store  StandStore
}

// NewStandWatcher builds the Stand's side of the engine.
func NewStandWatcher(engine *Engine, store StandStore) *StandWatcher {
	return &StandWatcher{engine: engine, store: store}
}

func (w *StandWatcher) candidate(item domain.StandItem) Candidate {
	project, id := item.ProjectID, item.ID
	return Candidate{
		Key: itemKey(project, id), ProjectID: project, Title: item.Title,
		Target: Target("item", project, id),
		Open:   CardLink("item", project, id),
		StillOpen: func(ctx context.Context) bool {
			current, found, err := w.store.GetStandItem(ctx, project, id)
			if err != nil {
				return true // not knowing is no reason to keep the owner uninformed
			}
			return found && current.StillWaits()
		},
	}
}

// ItemSet offers a new item that waits on the owner for a decision, a test or an
// action. An edit offers nothing, an item for information nothing, and an item
// set aside for a day is offered when that day starts.
func (w *StandWatcher) ItemSet(item domain.StandItem, created bool) {
	if item.Group != domain.StandGroupYou || item.Answered() {
		return
	}
	c := w.candidate(item)
	w.engine.CancelDue(c.Key)
	switch item.EffectiveCategory() {
	case domain.StandCategoryDecide, domain.StandCategoryTest, domain.StandCategoryDo:
		if created {
			w.engine.Offer(c)
		}
	case domain.StandCategoryLater:
		if item.Due != "" {
			w.engine.ScheduleDue(c, item.Due)
		}
	}
}

// ItemClosed takes an answered, dismissed or removed item out of every message.
func (w *StandWatcher) ItemClosed(project domain.ProjectID, id string) {
	w.engine.Closed(itemKey(project, id))
}

// Rehydrate picks up what was stored before the daemon started, once, from the
// items the caller read (it reads nothing itself, and nothing polls):
//
//   - a "later" item is scheduled for its due day only when that day is still to
//     come. A day that has started was announced by the run before, at its 00:00;
//   - an open decision, test or action is offered again, but only to a phone that
//     had not settled everything since the item arose (a message held for the
//     quiet hours is lost with the old process and is built again here, while
//     what a phone already heard is not repeated).
func (w *StandWatcher) Rehydrate(items []domain.StandItem) {
	for _, item := range items {
		if item.Group != domain.StandGroupYou || item.Answered() {
			continue
		}
		c := w.candidate(item)
		switch item.EffectiveCategory() {
		case domain.StandCategoryLater:
			if item.Due != "" {
				w.engine.ScheduleDueAhead(c, item.Due)
			}
		case domain.StandCategoryDecide, domain.StandCategoryTest, domain.StandCategoryDo:
			c.Since = item.CreatedAt
			if c.Since.IsZero() {
				c.Since = item.UpdatedAt
			}
			if !c.Since.IsZero() {
				w.engine.Offer(c)
			}
		}
	}
}

// NotificationHub is the notification fan-out (*notify.Hub).
type NotificationHub interface {
	Subscribe(projectID domain.ProjectID) (<-chan domain.NotificationEvent, func())
}

// RunNotifications offers the two kinds of notification that mean the owner is
// wanted (an orchestrator waiting for an answer, a parked Autopilot item) and
// closes them when they resolve. It blocks until ctx ends.
func (e *Engine) RunNotifications(ctx context.Context, hub NotificationHub) {
	events, unsubscribe := hub.Subscribe("")
	defer unsubscribe()
	for {
		select {
		case <-ctx.Done():
			return
		case event, ok := <-events:
			if !ok {
				return
			}
			switch event.Kind {
			case domain.NotificationCreated:
				e.fromNotification(event.Record)
			case domain.NotificationResolved:
				if key, ok := notificationKey(event.Record); ok {
					e.Closed(key)
				}
			}
		}
	}
}

func notificationKey(rec domain.NotificationRecord) (string, bool) {
	switch rec.Type {
	case domain.NotificationOrchestratorWaiting:
		return "q:" + string(rec.SessionID), true
	case domain.NotificationAutopilotParked:
		return "p:" + rec.SourceKey, true
	}
	return "", false
}

// Fixed lines: a notification's own text can hold an agent's words, a path or a
// mail; the phone gets only these.
const (
	orchestratorWaitsLine = "De orchestrator wacht op je antwoord."
	autopilotParkedLine   = "Autopilot wacht op je."
)

func (e *Engine) fromNotification(rec domain.NotificationRecord) {
	key, ok := notificationKey(rec)
	if !ok {
		return
	}
	switch rec.Type {
	case domain.NotificationOrchestratorWaiting:
		// A question the orchestrator declared is also a Stand card, which carries
		// the question as its title; that card is the one offered.
		if strings.HasPrefix(rec.SourceKey, domain.DeclaredWaitingSourceKeyPrefix) {
			return
		}
		session := string(rec.SessionID)
		e.Offer(Candidate{
			Key: key, ProjectID: rec.ProjectID, Title: orchestratorWaitsLine,
			Target: Target("orchestrator_input", rec.ProjectID, session),
			Open:   CardLink("orchestrator_input", rec.ProjectID, session),
		})
	case domain.NotificationAutopilotParked:
		c := Candidate{Key: key, ProjectID: rec.ProjectID, Title: autopilotParkedLine}
		// The parked item's own card is named by the id of its log line.
		if id := strings.TrimPrefix(rec.SourceKey, domain.AutopilotParkedSourceKeyPrefix); id != "" && !strings.ContainsAny(id, ": ") {
			c.Target = Target("autopilot_parked", rec.ProjectID, id)
			c.Open = CardLink("autopilot_parked", rec.ProjectID, id)
		}
		e.Offer(c)
	}
}
