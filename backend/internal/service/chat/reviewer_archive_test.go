package chat_test

import (
	"context"
	"errors"
	"log/slog"
	"sync/atomic"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

type archivableConversation struct {
	*hibernationConversation
	archived atomic.Int32
	err      error
}

func (c *archivableConversation) ArchiveConversation(context.Context) error {
	c.archived.Add(1)
	return c.err
}

func TestReviewerThreadIsArchivedWhenItStopsAndUnarchivedOnResume(t *testing.T) {
	stops := map[string]func(*chatsvc.Service, domain.ConversationOwner) error{
		"finished": func(svc *chatsvc.Service, owner domain.ConversationOwner) error {
			stopped, err := svc.StopIdleForOwner(context.Background(), owner, quietCutoff())
			if err == nil && !stopped {
				err = errors.New("idle reviewer was not stopped")
			}
			return err
		},
		"stopped outright": func(svc *chatsvc.Service, owner domain.ConversationOwner) error {
			return svc.StopForOwner(context.Background(), owner)
		},
	}
	for name, stop := range stops {
		for _, archiveErr := range []error{nil, errors.New("archive refused")} {
			label := name
			if archiveErr != nil {
				label += ", archive fails"
			}
			t.Run(label, func(t *testing.T) {
				ctx := context.Background()
				r := startIdleStopReviewer(t, "review-archive")
				if err := r.svc.StopForOwner(ctx, r.owner); err != nil {
					t.Fatal(err)
				}
				provider := newFakeConversation()
				conv := &archivableConversation{hibernationConversation: &hibernationConversation{fakeConversation: provider}, err: archiveErr}
				var resumed ports.ChatResumeConfig
				svc := chatsvc.New(chatsvc.Options{Store: r.st, Sessions: r.st, Reader: fullSnapshotReader(r.st), Log: slog.New(slog.DiscardHandler),
					NewID:   func() string { return "archive-generation" },
					Drivers: fakeRegistry{driver: fakeDriver{conv: conv, resumeCfg: &resumed}}})
				t.Cleanup(func() { svc.StopAll(context.Background()) })
				if _, err := svc.StartChat(ctx, chatsvc.StartConfig{Owner: r.owner, SessionID: testSession, ProjectID: testProject,
					Harness: domain.HarnessCodex, WorkspacePath: t.TempDir(), ProviderConversationID: provider.ProviderConversationID()}); err != nil {
					t.Fatalf("resume reviewer: %v", err)
				}
				if !resumed.Unarchive {
					t.Fatal("a reviewer resume must unarchive its thread first")
				}
				if got := conv.archived.Load(); got != 0 {
					t.Fatalf("archived %d times while the reviewer was running", got)
				}
				if err := stop(svc, r.owner); err != nil {
					t.Fatalf("stop: %v", err)
				}
				if got := conv.archived.Load(); got != 1 {
					t.Fatalf("archived %d times, want once", got)
				}
				if svc.HasLiveControllerForOwner(r.owner) {
					t.Fatal("the reviewer is still running")
				}
			})
		}
	}
}
