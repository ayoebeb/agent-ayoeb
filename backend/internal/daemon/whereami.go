package daemon

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

// recentSessions gives "where was I" the project's latest worker sessions, newest
// first, with the status the rest of the app shows.
type recentSessions struct {
	svc *sessionsvc.Service
}

func (r recentSessions) Recent(ctx context.Context, project domain.ProjectID) ([]domain.Session, error) {
	return r.svc.List(ctx, sessionsvc.ListFilter{ProjectID: project, Kind: domain.KindWorker, Limit: 5})
}
