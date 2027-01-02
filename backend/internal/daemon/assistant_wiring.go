package daemon

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/autopilotlearn"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	assistantsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/assistant"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// assistantHooksBinder is what the session manager offers for the assistant.
type assistantHooksBinder interface {
	SetAssistantHooks(sessionmanager.AssistantHooks)
}

// assistantSessions is the session service plus the one call the assistant needs
// to continue its earlier conversation.
type assistantSessions struct{ *sessionsvc.Service }

func (a assistantSessions) RestoreChat(ctx context.Context, id domain.SessionID) error {
	_, err := a.Restore(ctx, id)
	return err
}

// assistantDecisions shows the assistant what Autopilot learned from the owner.
type assistantDecisions struct{ svc *autopilotlearn.Service }

const maxAssistantDecisionLines = 30

func (d assistantDecisions) Lines() []string {
	view := d.svc.View()
	lines := make([]string, 0, len(view.Rules))
	for _, rule := range view.Rules {
		if len(lines) >= maxAssistantDecisionLines {
			break
		}
		text := strings.Join(strings.Fields(rule.Text), " ")
		if text == "" {
			continue
		}
		scope := rule.Scope
		if scope == "" || scope == "global" {
			lines = append(lines, text)
			continue
		}
		lines = append(lines, fmt.Sprintf("[%s] %s", scope, text))
	}
	return lines
}

// assistantLimits says the plan's limit is nearly reached when a recent reading
// of any Claude usage window is at or above assistantsvc.NearLimitPercent and
// that window has not reset yet.
type assistantLimits struct {
	readings interface {
		ListAgentLimitReadings(ctx context.Context, since time.Time) ([]domain.AgentLimitReading, error)
	}
	now func() time.Time
}

func (l assistantLimits) NearLimit(ctx context.Context) bool {
	now := l.now()
	readings, err := l.readings.ListAgentLimitReadings(ctx, now.Add(-2*time.Hour))
	if err != nil {
		return false
	}
	latest := map[string]domain.AgentLimitReading{}
	for _, r := range readings {
		if r.Provider != domain.AgentAccountProviderClaude {
			continue
		}
		key := r.AccountID + "/" + r.WindowID
		if cur, ok := latest[key]; !ok || r.ReadAt.After(cur.ReadAt) {
			latest[key] = r
		}
	}
	for _, r := range latest {
		if r.UsedPercent >= assistantsvc.NearLimitPercent && (r.ResetsAt == nil || r.ResetsAt.After(now)) {
			return true
		}
	}
	return false
}
