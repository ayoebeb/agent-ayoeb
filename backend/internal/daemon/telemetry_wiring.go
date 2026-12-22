package daemon

import (
	"context"
	"log/slog"
	"time"

	telemetryadapter "github.com/aoagents/agent-orchestrator/backend/internal/adapters/telemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// newTelemetrySink returns the local event sink. Events stay in the local
// database; nothing is sent to any outside service.
func newTelemetrySink(cfg config.Config, store *sqlite.Store, log *slog.Logger) ports.EventSink {
	if !cfg.Telemetry.Events {
		return telemetryadapter.NoopSink{}
	}
	return telemetryadapter.NewLocalSQLiteSink(store, log, cfg.Telemetry.LocalRetention)
}

const writeLockHeldEvent = "ao.daemon.write_lock_held"

func recordSlowWriteLocks(store *sqlite.Store, sink ports.EventSink) {
	store.SetWriteLockObserver(func(caller string, held time.Duration) {
		sink.Emit(context.Background(), ports.TelemetryEvent{
			Name:       writeLockHeldEvent,
			Source:     "daemon",
			OccurredAt: time.Now().UTC(),
			Level:      ports.TelemetryLevelWarn,
			Payload:    map[string]any{"caller": caller, "duration_ms": held.Milliseconds()},
		})
	})
}

// installMilestones backs first_for_install. Returned as a nil interface (not
// a typed nil) when there is no data dir, so services omit the property.
func installMilestones(cfg config.Config) ports.InstallMilestones {
	if m := telemetryadapter.NewMilestones(cfg.DataDir); m != nil {
		return m
	}
	return nil
}
