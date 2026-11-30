package ports

import (
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// NotificationIntent is the lifecycle-to-notification-producer contract. It is
// not an HTTP DTO; lifecycle fills it from facts it already has after the
// underlying session/PR state write succeeds.
type NotificationIntent struct {
	Type      domain.NotificationType
	SessionID domain.SessionID
	ProjectID domain.ProjectID
	PRURL     string
	CreatedAt time.Time
	// SourceKey makes one terminal fact idempotent across retries and restarts.
	SourceKey string

	// Enrichment hints. These avoid storage reads on the hot path.
	SessionDisplayName string
	// ProjectName and Detail enrich an orchestrator_waiting intent: the project
	// the orchestrator belongs to, and the one-line question it is waiting on.
	// ProjectName is optional (the manager looks it up when empty); an empty
	// Detail means the wait came from a pending approval or input request.
	ProjectName    string
	Detail         string
	PRNumber       int
	PRTitle        string
	PRSourceBranch string
	PRTargetBranch string
	Provider       string
	Repo           string

	// Usage-limit hints: the provider's name for the limit (5-hour, weekly), when
	// it resets (zero when the provider did not say), the account's provider
	// label such as Claude, and whether AO will continue the stopped sessions.
	UsageLimitWindow     string
	UsageLimitResetsAt   time.Time
	UsageLimitProvider   string
	UsageLimitAutoResume bool
	// UsageLimitSwitchPrompt is set when another signed-in account could take the
	// stopped sessions, so the notification points at the switch-or-wait prompt.
	UsageLimitSwitchPrompt bool
}

// NotificationResolution is the lifecycle-to-notification-producer contract for
// closing notifications whose underlying issue went away. Lifecycle fills it
// after the durable fact that resolves the issue is written — the session left
// the needs-input family, the PR stopped waiting on a merge.
//
// PRURL wins when set (a PR-scoped notification can outlive its session's
// activity churn); otherwise the resolution is scoped to SessionID.
type NotificationResolution struct {
	Type       domain.NotificationType
	SessionID  domain.SessionID
	PRURL      string
	ResolvedAt time.Time
	// KeepDeclared, for orchestrator_waiting, leaves the questions the
	// orchestrator declared open: only waits derived from its activity are over.
	KeepDeclared bool
}
