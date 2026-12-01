package daemon

import (
	"context"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/diskguard"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// settingsStore adapts the SQLite store to the settings service's Store.
//
// The two define their own snapshot types so neither depends on the other's; this
// is the one place that knows both, keeping the translation in the wiring.
// settingsStore adapts the sqlite store. dataDir and logger are for mirroring the
// daemon.log rotation setting into the flag file the desktop app reads.
type settingsStore struct {
	store   *sqlite.Store
	dataDir string
	logger  *slog.Logger
}

var _ settingssvc.Store = settingsStore{}

func (s settingsStore) GetAppSettings(ctx context.Context) (settingssvc.Snapshot, error) {
	row, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return settingssvc.Snapshot{}, err
	}
	return settingssvc.Snapshot{
		DefaultSessionMode:                 row.DefaultSessionMode,
		HarnessDefaults:                    row.HarnessDefaults,
		VersionRefresh:                     row.VersionRefresh,
		ComputerUse:                        row.ComputerUse,
		SessionRetentionDays:               row.SessionRetentionDays,
		OrchestratorWaitingEnabled:         row.OrchestratorWaitingEnabled,
		OrchestratorWaitingRenotifyMinutes: row.OrchestratorWaitingRenotifyMinutes,
		UsageLimitAutoResume:               row.UsageLimitAutoResume,
		UsageLimitMaxResumes:               row.UsageLimitMaxResumes,
		GoCacheLimitGB:                     row.GoCacheLimitGB,
		GoCacheAutoClean:                   row.GoCacheAutoClean,
		SessionTempAutoClean:               row.SessionTempAutoClean,
		DaemonLogRotation:                  row.DaemonLogRotation,
		MinFreeDiskGB:                      row.MinFreeDiskGB,
		UpdatedAt:                          row.UpdatedAt,
	}, nil
}

func (s settingsStore) SetOrchestratorWaiting(ctx context.Context, enabled bool, renotifyMinutes int, now time.Time) error {
	return s.store.SetOrchestratorWaiting(ctx, enabled, renotifyMinutes, now)
}

func (s settingsStore) SetDefaultSessionMode(
	ctx context.Context,
	mode domain.SessionMode,
	now time.Time,
) error {
	return s.store.SetDefaultSessionMode(ctx, mode, now)
}

func (s settingsStore) SetVersionRefresh(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetVersionRefresh(ctx, enabled, now)
}

func (s settingsStore) SetComputerUse(ctx context.Context, enabled bool, now time.Time) error {
	return s.store.SetComputerUse(ctx, enabled, now)
}

func (s settingsStore) SetSessionRetentionDays(ctx context.Context, days int, now time.Time) error {
	return s.store.SetSessionRetentionDays(ctx, days, now)
}

func (s settingsStore) SetStorageLimits(ctx context.Context, goCacheLimitGB int, goCacheAutoClean bool, minFreeDiskGB int, sessionTempAutoClean, daemonLogRotation bool, now time.Time) error {
	if err := s.store.SetStorageLimits(ctx, goCacheLimitGB, goCacheAutoClean, minFreeDiskGB, sessionTempAutoClean, daemonLogRotation, now); err != nil {
		return err
	}
	diskguard.WriteLogRotationFlag(s.dataDir, daemonLogRotation, s.logger)
	return nil
}

func (s settingsStore) SetUsageLimitAutoResume(ctx context.Context, enabled bool, maxConcurrent int, now time.Time) error {
	return s.store.SetUsageLimitAutoResume(ctx, enabled, maxConcurrent, now)
}

func (s settingsStore) SetHarnessDefault(ctx context.Context, agent domain.AgentHarness, value domain.HarnessDefault, now time.Time) error {
	return s.store.SetHarnessDefault(ctx, agent, value, now)
}
