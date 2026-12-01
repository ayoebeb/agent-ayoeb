package daemon

import (
	"context"
	"log/slog"
	"path/filepath"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/diskguard"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// newSessionTemp owns the per-session temp folders. Removing one is off until the
// user turns it on in Settings; it then only removes a folder AO made for a
// session that has ended (see diskguard.SessionTempDir.Discard).
func newSessionTemp(cfg config.Config, store *sqlite.Store, log *slog.Logger) *diskguard.SessionTempDir {
	return diskguard.NewSessionTempDir(cfg.DataDir, diskguard.SessionTempOptions{
		Remove: gitworktree.RemoveAll,
		AutoClean: func(ctx context.Context) (bool, error) {
			settings, err := store.GetAppSettings(ctx)
			return settings.SessionTempAutoClean, err
		},
		Live: func(ctx context.Context, session string) (bool, error) {
			rec, ok, err := store.GetSession(ctx, domain.SessionID(session))
			if err != nil {
				return true, err
			}
			return ok && !rec.IsTerminated, nil
		},
		Logger: log,
	})
}

// newLowDiskCheck refuses new worktrees while the data dir's disk is nearly full.
func newLowDiskCheck(cfg config.Config, store *sqlite.Store, notifications notificationSink, log *slog.Logger) func(context.Context, domain.ProjectID) error {
	guard := &diskguard.LowDisk{
		Path: filepath.Join(cfg.DataDir, "worktrees"),
		MinFreeGB: func(ctx context.Context) (int, error) {
			settings, err := store.GetAppSettings(ctx)
			return settings.MinFreeDiskGB, err
		},
		Notify: func(ctx context.Context, project domain.ProjectID, detail string) {
			notifyLowDisk(ctx, store, notifications, project, detail, time.Now(), log)
		},
		Logger: log,
	}
	return guard.Check
}

// notifyLowDisk raises at most one notification a day. A notification belongs
// to a session, so it goes on the project's orchestrator, else on any live
// session that has a workspace: never on the spawn being refused, whose row is
// rolled back and would take the notification with it.
func notifyLowDisk(ctx context.Context, store *sqlite.Store, notifications notificationSink, project domain.ProjectID, detail string, now time.Time, log *slog.Logger) {
	if notifications == nil {
		return
	}
	sessions, err := store.ListAllSessions(ctx)
	if err != nil {
		log.Warn("low disk notification: list sessions", "error", err)
		return
	}
	var target domain.SessionRecord
	best := 0
	for _, rec := range sessions {
		if rec.IsTerminated || rec.Metadata.WorkspacePath == "" {
			continue
		}
		score := 1
		if rec.ProjectID == project {
			score += 2
		}
		if rec.Kind == domain.KindOrchestrator {
			score++
		}
		if score > best {
			target, best = rec, score
		}
	}
	if best == 0 {
		return
	}
	if err := notifications.Notify(ctx, ports.NotificationIntent{
		Type:      domain.NotificationLowDisk,
		SessionID: target.ID,
		ProjectID: target.ProjectID,
		SourceKey: "low_disk:" + now.Format(time.DateOnly),
		Detail:    detail,
		CreatedAt: now.UTC(),
	}); err != nil {
		log.Warn("low disk notification failed", "error", err)
	}
}

// syncLogRotationFlag writes the daemon.log rotation setting where the desktop
// app can read it before the daemon is up (see diskguard.LogRotationFlagPath).
func syncLogRotationFlag(ctx context.Context, cfg config.Config, settings *settingssvc.Service, log *slog.Logger) {
	snapshot, err := settings.Get(ctx)
	if err != nil {
		log.Warn("daemon.log rotation: could not read the setting; leaving the flag as it is", "error", err)
		return
	}
	diskguard.WriteLogRotationFlag(cfg.DataDir, snapshot.DaemonLogRotation, log)
}

// startGoCacheLimit keeps the shared Go build cache under its limit.
func startGoCacheLimit(ctx context.Context, cfg config.Config, settings *settingssvc.Service, log *slog.Logger) {
	limiter := &diskguard.GoCacheLimiter{
		CacheDir:  diskguard.GoCacheDir(cfg.DataDir),
		StatePath: filepath.Join(cfg.DataDir, "gocache-check.json"),
		Settings: func(ctx context.Context) (diskguard.GoCacheSettings, error) {
			snapshot, err := settings.Get(ctx)
			return diskguard.GoCacheSettings{LimitGB: snapshot.GoCacheLimitGB, AutoClean: snapshot.GoCacheAutoClean}, err
		},
		Logger: log,
	}
	go limiter.Run(ctx)
}
