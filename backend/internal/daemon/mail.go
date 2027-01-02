package daemon

import (
	"context"
	"log/slog"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/push/standalerts"
	standsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

// mailNotifier hands the one calm notice about a reply to the phone notification
// engine, which owns quiet hours, bundling and the daily calm. With no phone
// notifications set up it does nothing.
type mailNotifier struct {
	alerts *standalerts.Engine
}

func (n mailNotifier) Reply(_ context.Context, key, text string, report func(delivered bool)) {
	if n.alerts == nil {
		report(false)
		return
	}
	n.alerts.Offer(standalerts.Candidate{Key: key, ProjectID: domain.AssistantProjectID, Title: text, Report: report})
}

// mailCards puts the one "sign in again" card on the Stand. It needs no assistant.
type mailCards struct {
	stand *standsvc.Service
	log   *slog.Logger
}

func (c mailCards) Put(ctx context.Context, id, title, detail string) {
	if _, err := c.stand.SetNotice(ctx, standsvc.SetInput{ID: id, Title: title, Detail: detail}); err != nil {
		c.log.Warn("mail: put the sign-in card", "err", err)
	}
}

func (c mailCards) Open(ctx context.Context, id string) bool { return c.stand.NoticeOpen(ctx, id) }

func (c mailCards) Remove(ctx context.Context, id string) {
	if err := c.stand.RemoveNotice(ctx, id); err != nil {
		c.log.Warn("mail: remove the sign-in card", "err", err)
	}
}

// morningNotice hands the one calm good-morning notice to the phone notification
// engine, which owns quiet hours, bundling and the phone that already shows the
// card. It says whether the notice was offered; with no phone set up it is not.
func morningNotice(alerts *standalerts.Engine, id string, open func(context.Context) bool) func(key, title string) bool {
	return func(key, title string) bool {
		if alerts == nil {
			return false
		}
		return alerts.Offer(standalerts.Candidate{
			Key: key, ProjectID: domain.AssistantProjectID, Title: title,
			Target: standalerts.Target("item", domain.AssistantProjectID, id),
			Open:   standalerts.CardLink("item", domain.AssistantProjectID, id),
			StillOpen: open,
		})
	}
}
