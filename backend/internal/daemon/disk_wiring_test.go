package daemon

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

type recordingNotifications struct{ intents []ports.NotificationIntent }

func (r *recordingNotifications) Notify(_ context.Context, intent ports.NotificationIntent) error {
	r.intents = append(r.intents, intent)
	return nil
}

func (r *recordingNotifications) Resolve(context.Context, ports.NotificationResolution) error {
	return nil
}

func TestDiskDefaultsAndLowDiskNotificationWithoutSessions(t *testing.T) {
	store := sqlitetest.MustOpen(t)
	ctx := context.Background()
	settings, err := store.GetAppSettings(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if settings.GoCacheLimitGB != 10 || settings.GoCacheAutoClean || settings.SessionTempAutoClean || settings.DaemonLogRotation || settings.MinFreeDiskGB != 15 {
		t.Fatalf("defaults = %d/%v/%v/%v/%d, want 10, nothing removed or rotated by itself, 15", settings.GoCacheLimitGB, settings.GoCacheAutoClean, settings.SessionTempAutoClean, settings.DaemonLogRotation, settings.MinFreeDiskGB)
	}
	if err := store.SetStorageLimits(ctx, 20, true, 0, true, true, time.Now()); err != nil {
		t.Fatal(err)
	}
	if settings, err = store.GetAppSettings(ctx); err != nil || settings.GoCacheLimitGB != 20 || !settings.GoCacheAutoClean || !settings.SessionTempAutoClean || !settings.DaemonLogRotation || settings.MinFreeDiskGB != 0 {
		t.Fatalf("saved = %+v, err = %v", settings, err)
	}

	sink := &recordingNotifications{}
	notifyLowDisk(ctx, store, sink, domain.ProjectID("proj"), "detail", time.Now(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	if len(sink.intents) != 0 {
		t.Fatalf("no session to attach to, got %+v", sink.intents)
	}

	now := time.Now().UTC()
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "proj", Path: t.TempDir(), RegisteredAt: now}); err != nil {
		t.Fatal(err)
	}
	var ids []domain.SessionID
	for _, kind := range []domain.SessionKind{domain.KindOrchestrator, domain.KindWorker} {
		rec, err := store.CreateSession(ctx, domain.SessionRecord{
			ProjectID: "proj", Kind: kind, Harness: domain.HarnessClaudeCode,
			Metadata:  domain.SessionMetadata{WorkspacePath: "/ws/" + string(kind)},
			Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
			CreatedAt: now, UpdatedAt: now,
		})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, rec.ID)
	}
	notifyLowDisk(ctx, store, sink, "proj", "detail", now, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if len(sink.intents) != 1 || sink.intents[0].SessionID != ids[0] || sink.intents[0].SourceKey != "low_disk:"+now.Format(time.DateOnly) {
		t.Fatalf("intents = %+v, want one on the orchestrator %s", sink.intents, ids[0])
	}

	// The migration admits the type, and the day's source key keeps it to one.
	record := domain.NotificationRecord{
		ID: "n1", SessionID: ids[0], ProjectID: "proj", Type: domain.NotificationLowDisk, Title: "Low disk space",
		Status: domain.NotificationUnread, CreatedAt: now, SourceKey: sink.intents[0].SourceKey,
	}
	if _, inserted, err := store.CreateNotification(ctx, record); err != nil || !inserted {
		t.Fatalf("first insert: inserted = %v, err = %v", inserted, err)
	}
	record.ID = "n2"
	if _, inserted, err := store.CreateNotification(ctx, record); err != nil || inserted {
		t.Fatalf("second insert: inserted = %v, err = %v", inserted, err)
	}
}
