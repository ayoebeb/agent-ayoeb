package ports

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// TelemetryLevel is the severity of a telemetry event.
type TelemetryLevel string

const (
	// TelemetryLevelDebug marks verbose diagnostic events.
	TelemetryLevelDebug TelemetryLevel = "debug"
	// TelemetryLevelInfo marks normal operational events.
	TelemetryLevelInfo TelemetryLevel = "info"
	// TelemetryLevelWarn marks degraded but non-fatal events.
	TelemetryLevelWarn TelemetryLevel = "warn"
	// TelemetryLevelError marks failed operations.
	TelemetryLevelError TelemetryLevel = "error"
)

// TelemetryEvent is a structured operational/product event emitted by the
// daemon. Payload must be allowlisted at the call site; sinks may serialize it
// but must not mutate it.
type TelemetryEvent struct {
	Name       string
	Source     string
	OccurredAt time.Time
	Level      TelemetryLevel
	ProjectID  *domain.ProjectID
	SessionID  *domain.SessionID
	RequestID  string
	Payload    map[string]any
}

// EventSink consumes structured telemetry events. Implementations should be
// best-effort: a slow or failing sink must not break the user action that
// emitted the event.
type EventSink interface {
	Emit(ctx context.Context, ev TelemetryEvent)
	Close(ctx context.Context) error
}

// InstallMilestones claims install-lifetime "firsts" durably (marker files in
// the data dir), so a "first" telemetry flag fires once per install instead of
// whenever a table happens to be empty. known is false when the marker could
// not be read or written.
type InstallMilestones interface {
	Claim(name string) (first bool, known bool)
}

// FirstForInstall resolves first_for_install for a milestone. The marker alone
// would misreport an install upgraded from a build without markers, whose
// first post-upgrade session is not its first ever, so the caller's "no prior
// rows" check must agree too. ok is false when the answer is unknown and the
// property should be omitted.
func FirstForInstall(m InstallMilestones, name string, noPriorRows bool) (first, ok bool) {
	if m == nil {
		return false, false
	}
	claimed, known := m.Claim(name)
	if !known {
		return false, false
	}
	return claimed && noPriorRows, true
}
