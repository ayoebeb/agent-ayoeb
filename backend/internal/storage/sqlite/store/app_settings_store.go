package store

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// Daemon-owned user preferences.
//
// The row is seeded by migration, so a read is a plain SELECT and no caller has
// to handle "settings do not exist yet".

// AppSettings is the durable preference set. Field-compatible with
// service/settings.Snapshot, which the daemon wiring adapts.
type AppSettings struct {
	HarnessDefaults map[string]domain.HarnessDefault
	// DefaultSessionMode is the interface a new session gets when the spawn does
	// not name one. Never applied to an existing session: only an explicit
	// interface transition changes a live session's committed mode, so
	// changing this only affects sessions created afterwards.
	DefaultSessionMode domain.SessionMode
	// VersionRefresh moves idle open sessions to a harness release installed
	// while they ran.
	VersionRefresh bool
	// ComputerUse gives new chat sessions tools to drive desktop apps through
	// Cua Driver.
	ComputerUse bool
	// SessionRetentionDays is how long an archived session is kept before the
	// daemon deletes it; 0 keeps it.
	SessionRetentionDays int
	// OrchestratorWaitingEnabled turns the distinct "orchestrator is waiting for
	// you" notification on or off.
	OrchestratorWaitingEnabled bool
	// OrchestratorWaitingRenotifyMinutes is how long a question stays unanswered
	// before it is announced a second time; 0 turns the reminder off.
	OrchestratorWaitingRenotifyMinutes int
	// UsageLimitAutoResume continues sessions stopped on a usage limit once the
	// window resets; UsageLimitMaxResumes caps how many continued turns run at once.
	UsageLimitAutoResume bool
	UsageLimitMaxResumes int
	// GoCacheLimitGB is the size above which the shared Go build cache is due
	// for clearing (0 is off); GoCacheAutoClean clears it rather than only log.
	GoCacheLimitGB   int
	GoCacheAutoClean bool
	// MinFreeDiskGB refuses new worktrees below this much free space; 0 is off.
	MinFreeDiskGB int
	// SessionTempAutoClean removes a finished session's temp folder; off only logs.
	SessionTempAutoClean bool
	// DaemonLogRotation lets the desktop app rotate daemon.log, dropping old lines; off only notes what it would drop.
	DaemonLogRotation bool
	UpdatedAt         time.Time
}

// GetAppSettings reads the preference row.
func (s *Store) GetAppSettings(ctx context.Context) (AppSettings, error) {
	row, err := s.qr.GetAppSettings(ctx)
	if err != nil {
		return AppSettings{}, fmt.Errorf("read app settings: %w", err)
	}
	defaults := make(map[string]domain.HarnessDefault)
	if err := json.Unmarshal([]byte(row.HarnessDefaults), &defaults); err != nil {
		return AppSettings{}, fmt.Errorf("read harness defaults: %w", err)
	}
	return AppSettings{
		HarnessDefaults: defaults,
		// Normalized on read: a value written by a build that knows a mode this
		// one does not must still resolve to something dispatchable.
		DefaultSessionMode:                 domain.NormalizeSessionMode(row.DefaultSessionMode),
		VersionRefresh:                     row.VersionRefresh,
		ComputerUse:                        row.ComputerUse,
		SessionRetentionDays:               int(row.SessionRetentionDays),
		OrchestratorWaitingEnabled:         row.OrchestratorWaitingEnabled != 0,
		OrchestratorWaitingRenotifyMinutes: int(row.OrchestratorWaitingRenotifyMinutes),
		UsageLimitAutoResume:               row.UsageLimitAutoResume,
		UsageLimitMaxResumes:               int(row.UsageLimitMaxResumes),
		GoCacheLimitGB:                     int(row.GoCacheLimitGb),
		GoCacheAutoClean:                   row.GoCacheAutoClean != 0,
		MinFreeDiskGB:                      int(row.MinFreeDiskGb),
		SessionTempAutoClean:               row.SessionTempAutoClean != 0,
		DaemonLogRotation:                  row.DaemonLogRotation != 0,
		UpdatedAt:                          row.UpdatedAt,
	}, nil
}

// SetDefaultSessionMode persists the default interface for new sessions.
func (s *Store) SetDefaultSessionMode(ctx context.Context, mode domain.SessionMode, now time.Time) error {
	if !mode.Valid() {
		return fmt.Errorf("invalid session mode %q", mode)
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetDefaultSessionMode(ctx, gen.SetDefaultSessionModeParams{
		DefaultSessionMode: mode,
		UpdatedAt:          now,
	}); err != nil {
		return fmt.Errorf("set session mode: %w", err)
	}
	return nil
}

// SetVersionRefresh persists whether open sessions move to new harness releases.
func (s *Store) SetVersionRefresh(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetVersionRefresh(ctx, gen.SetVersionRefreshParams{
		VersionRefresh: enabled,
		UpdatedAt:      now,
	}); err != nil {
		return fmt.Errorf("set version refresh: %w", err)
	}
	return nil
}

// SetComputerUse persists whether new chat sessions get the computer-use tools.
func (s *Store) SetComputerUse(ctx context.Context, enabled bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetComputerUse(ctx, gen.SetComputerUseParams{
		ComputerUse: enabled,
		UpdatedAt:   now,
	}); err != nil {
		return fmt.Errorf("set computer use: %w", err)
	}
	return nil
}

// SetSessionRetentionDays persists how long archived sessions are kept.
func (s *Store) SetSessionRetentionDays(ctx context.Context, days int, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetSessionRetentionDays(ctx, gen.SetSessionRetentionDaysParams{
		SessionRetentionDays: int64(days),
		UpdatedAt:            now,
	}); err != nil {
		return fmt.Errorf("set session retention: %w", err)
	}
	return nil
}

// SetStorageLimits persists the disk limits.
func (s *Store) SetStorageLimits(ctx context.Context, goCacheLimitGB int, goCacheAutoClean bool, minFreeDiskGB int, sessionTempAutoClean, daemonLogRotation bool, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	autoClean := int64(0)
	if goCacheAutoClean {
		autoClean = 1
	}
	tempClean := int64(0)
	if sessionTempAutoClean {
		tempClean = 1
	}
	logRotation := int64(0)
	if daemonLogRotation {
		logRotation = 1
	}
	if err := s.qw.SetStorageLimits(ctx, gen.SetStorageLimitsParams{
		GoCacheLimitGb:       int64(goCacheLimitGB),
		GoCacheAutoClean:     autoClean,
		MinFreeDiskGb:        int64(minFreeDiskGB),
		SessionTempAutoClean: tempClean,
		DaemonLogRotation:    logRotation,
		UpdatedAt:            now,
	}); err != nil {
		return fmt.Errorf("set storage limits: %w", err)
	}
	return nil
}

// SetOrchestratorWaiting persists the orchestrator-waiting notification
// preferences: whether it is on, and the minutes before the one reminder.
func (s *Store) SetOrchestratorWaiting(ctx context.Context, enabled bool, renotifyMinutes int, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var flag int64
	if enabled {
		flag = 1
	}
	if err := s.qw.SetOrchestratorWaiting(ctx, gen.SetOrchestratorWaitingParams{
		OrchestratorWaitingEnabled:         flag,
		OrchestratorWaitingRenotifyMinutes: int64(renotifyMinutes),
		UpdatedAt:                          now,
	}); err != nil {
		return fmt.Errorf("set orchestrator waiting: %w", err)
	}
	return nil
}

// SetHarnessDefault updates one entry atomically so concurrent saves for other
// harnesses cannot overwrite each other. Empty values remove the override.
func (s *Store) SetHarnessDefault(ctx context.Context, agent domain.AgentHarness, value domain.HarnessDefault, now time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	path := `$."` + string(agent) + `"`
	if value.IsZero() {
		return s.qw.ResetHarnessDefault(ctx, gen.ResetHarnessDefaultParams{HarnessPath: path, UpdatedAt: now})
	}
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return s.qw.SetHarnessDefault(ctx, gen.SetHarnessDefaultParams{HarnessPath: path, Config: string(data), UpdatedAt: now})
}
