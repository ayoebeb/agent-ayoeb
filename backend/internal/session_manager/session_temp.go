package sessionmanager

import (
	"context"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// CheckRoomForWorktree reports whether a new worktree would be refused for low
// disk space, for a caller that has to remove something first.
func (m *Manager) CheckRoomForWorktree(ctx context.Context, project domain.ProjectID) error {
	if m.roomForWorktree == nil {
		return nil
	}
	return m.roomForWorktree(ctx, project)
}

// SessionTempDirs owns one temp folder per worker session.
type SessionTempDirs interface {
	Ensure(session string) (string, error)
	Discard(ctx context.Context, session string) error
	// ConfirmStopped records, in the folder, that the session's agent was
	// confirmed stopped. Discard removes nothing without it.
	ConfirmStopped(session string) error
}

// sessionTempDiscardTimeout bounds the safety check of one folder.
const sessionTempDiscardTimeout = time.Minute

// sessionTempEnvKeys point a worker's temp files at its own folder. GOCACHE is
// deliberately not here: the build cache is shared between sessions.
var sessionTempEnvKeys = []string{"TMP", "TEMP", "GOTMPDIR"}

// applySessionTempEnv gives a worker its own temp folder. A project that sets
// one of these itself keeps its value, and a folder that cannot be made leaves
// the inherited temp in place rather than blocking the launch.
func (m *Manager) applySessionTempEnv(id domain.SessionID, projectEnv, env map[string]string, caseInsensitive bool) {
	if m.sessionTemp == nil {
		return
	}
	rec, ok, err := m.store.GetSession(context.Background(), id)
	if err != nil || !ok || rec.Kind != domain.KindWorker {
		return
	}
	dir, err := m.sessionTemp.Ensure(string(id))
	if err != nil {
		m.logger.Warn("session temp folder unavailable; using the system temp folder", "session", id, "error", err)
		return
	}
	for _, key := range sessionTempEnvKeys {
		if projectSetsEnv(projectEnv, key, caseInsensitive) {
			continue
		}
		setProtectedEnv(env, key, dir, caseInsensitive)
	}
}

func projectSetsEnv(projectEnv map[string]string, key string, caseInsensitive bool) bool {
	for existing := range projectEnv {
		if existing == key || (caseInsensitive && strings.EqualFold(existing, key)) {
			return true
		}
	}
	return false
}

// confirmSessionTempStopped records that the agent stopped, right where the stop
// was confirmed, so the fact outlives this call and later cleanup retries. A
// failure to record it keeps the folder.
func (m *Manager) confirmSessionTempStopped(id domain.SessionID) {
	if m.sessionTemp == nil {
		return
	}
	if err := m.sessionTemp.ConfirmStopped(string(id)); err != nil {
		m.logger.Warn("session temp: could not record the confirmed stop; the folder is kept", "session", id, "error", err)
	}
}

// discardSessionTemp removes the temp folder of a session whose agent has been
// stopped, when the user has turned that on (the guard only logs otherwise) and
// the guard's checks pass. A folder that stays is tried again by the next cleanup.
func (m *Manager) discardSessionTemp(id domain.SessionID) {
	if m.sessionTemp == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), sessionTempDiscardTimeout)
	defer cancel()
	if err := m.sessionTemp.Discard(ctx, string(id)); err != nil {
		m.logger.Warn("session temp folder kept", "session", id, "error", err)
	}
}

// discardEndedSessionTemp is discardSessionTemp for a caller that does not
// already hold the session: it skips one that a restore has made live again.
func (m *Manager) discardEndedSessionTemp(ctx context.Context, id domain.SessionID) {
	if m.sessionTemp == nil {
		return
	}
	if err := m.beginAgentOperation(ctx, id, agentOperationKill); err != nil {
		return
	}
	defer m.endAgentOperation(id, agentOperationKill)
	if rec, ok, err := m.store.GetSession(ctx, id); err != nil || !ok || !rec.IsTerminated {
		return
	}
	m.discardSessionTemp(id)
}
