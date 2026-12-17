package chat_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

func TestReviewerStartsFreshWhenItsThreadIsGone(t *testing.T) {
	for _, tc := range []struct {
		name      string
		resumeErr error
		wantFresh bool
	}{
		{"thread gone", fmt.Errorf("%w: %w", ports.ErrChatResumeFailed, ports.ErrChatConversationMissing), true},
		{"other resume failure", fmt.Errorf("%w: app-server is overloaded", ports.ErrChatResumeFailed), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := openStore(t)
			now := time.Now().UTC()
			const reviewID = "review-missing-thread"
			if err := st.UpsertReview(ctx, domain.Review{ID: reviewID, SessionID: testSession, ProjectID: testProject,
				Harness: domain.ReviewerCodex, InterfaceMode: domain.ReviewerInterfaceChat, CreatedAt: now, UpdatedAt: now}); err != nil {
				t.Fatal(err)
			}
			conversation := func(id string) ports.ChatConversation {
				conv := newFakeConversation()
				conv.providerConversationID = id
				return conv
			}
			next, gone := "old-thread", false
			driver := fakeDriver{
				start: func(ports.ChatStartConfig) (ports.ChatConversation, error) { return conversation(next), nil },
				resume: func(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
					if gone && cfg.ProviderConversationID == "old-thread" {
						return nil, tc.resumeErr
					}
					return conversation(cfg.ProviderConversationID), nil
				},
			}
			var ids atomic.Uint64
			svc := chatsvc.New(chatsvc.Options{Store: st, Sessions: st, Reader: fullSnapshotReader(st), Log: slog.New(slog.DiscardHandler),
				NewID:   func() string { return fmt.Sprintf("missing-thread-%d", ids.Add(1)) },
				Drivers: fakeRegistry{driver: driver}})
			t.Cleanup(func() { svc.StopAll(context.Background()) })
			owner := domain.ReviewConversationOwner(reviewID)
			start := func(threadID string) (chatsvc.StartResult, error) {
				return svc.StartChat(ctx, chatsvc.StartConfig{Owner: owner, SessionID: testSession, ProjectID: testProject,
					Harness: domain.HarnessCodex, WorkspacePath: t.TempDir(), ProviderConversationID: threadID})
			}
			stop := func() {
				t.Helper()
				if err := svc.StopForOwner(ctx, owner); err != nil {
					t.Fatal(err)
				}
			}

			if _, err := start(""); err != nil {
				t.Fatalf("first pass: %v", err)
			}
			stop()
			next, gone = "new-thread", true

			started, err := start("old-thread")
			if !tc.wantFresh {
				if !errors.Is(err, ports.ErrChatResumeFailed) {
					t.Fatalf("start = %v, want the resume failure", err)
				}
				return
			}
			if err != nil || started.ProviderConversationID != "new-thread" {
				t.Fatalf("start = %q, %v; want a fresh new-thread", started.ProviderConversationID, err)
			}
			review, found, err := st.GetReviewByID(ctx, reviewID)
			if err != nil || !found || review.ProviderConversationID != "new-thread" {
				t.Fatalf("stored thread = %q (found=%v, err=%v), want new-thread", review.ProviderConversationID, found, err)
			}

			// The pass after this one resumes the replacement like any other thread.
			stop()
			next = "unexpected-third-thread"
			again, err := start("new-thread")
			if err != nil || again.ProviderConversationID != "new-thread" {
				t.Fatalf("next pass = %q, %v; want new-thread resumed", again.ProviderConversationID, err)
			}
		})
	}
}
