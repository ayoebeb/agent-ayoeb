package chat_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

func startIdleStopReviewer(t *testing.T, reviewID string) (*chatsvc.Service, *store.Store, *fakeConversation, domain.ConversationOwner) {
	t.Helper()
	ctx := context.Background()
	st := openStore(t)
	now := time.Now().UTC()
	if err := st.UpsertReview(ctx, domain.Review{ID: reviewID, SessionID: testSession, ProjectID: testProject,
		Harness: domain.ReviewerCodex, InterfaceMode: domain.ReviewerInterfaceChat, CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	provider := newFakeConversation()
	provider.onSend = func(turn string) {
		provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnStarted, ProviderTurnID: turn})
	}
	var ids atomic.Uint64
	svc := chatsvc.New(chatsvc.Options{Store: st, Sessions: st, Reader: fullSnapshotReader(st), Log: slog.New(slog.DiscardHandler),
		NewID:   func() string { return fmt.Sprintf("%s-%d", reviewID, ids.Add(1)) },
		Drivers: fakeRegistry{driver: fakeDriver{conv: provider}}})
	t.Cleanup(func() { svc.StopAll(context.Background()) })
	owner := domain.ReviewConversationOwner(reviewID)
	if _, err := svc.Start(ctx, chatsvc.StartConfig{Owner: owner, SessionID: testSession, ProjectID: testProject,
		Harness: domain.HarnessCodex, WorkspacePath: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	return svc, st, provider, owner
}

func TestStopIdleForOwnerKeepsAReviewerThatAcceptedAFollowUp(t *testing.T) {
	ctx := context.Background()
	svc, st, _, owner := startIdleStopReviewer(t, "review-followup")
	if _, err := svc.SendForOwner(ctx, owner, ports.ChatUserMessage{Text: "why did you approve?"}); err != nil {
		t.Fatal(err)
	}
	stopped, err := svc.StopIdleForOwner(ctx, owner)
	if err != nil || stopped || !svc.HasLiveControllerForOwner(owner) {
		t.Fatalf("idle stop with a running follow-up: stopped=%v err=%v", stopped, err)
	}
	conversation, err := st.ConversationForReview(ctx, owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	awaitStoreSnapshot(t, st, conversation.ID, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateRunning
	})
}

// Whichever side wins, a follow-up is either refused or kept; it is never
// accepted and then ended by the stop.
func TestStopIdleForOwnerRacingAFollowUpNeverLosesIt(t *testing.T) {
	for i := range 20 {
		ctx := context.Background()
		svc, _, _, owner := startIdleStopReviewer(t, fmt.Sprintf("review-race-%d", i))
		var (
			wg      sync.WaitGroup
			sendErr error
			stopped bool
			stopErr error
		)
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, sendErr = svc.SendForOwner(ctx, owner, ports.ChatUserMessage{Text: "one more thing"})
		}()
		go func() {
			defer wg.Done()
			stopped, stopErr = svc.StopIdleForOwner(ctx, owner)
		}()
		wg.Wait()
		if stopErr != nil {
			t.Fatalf("idle stop: %v", stopErr)
		}
		if sendErr == nil && stopped {
			t.Fatal("a follow-up was accepted and its controller was stopped")
		}
		if sendErr != nil && !errors.Is(sendErr, chatsvc.ErrControllerHandoff) && !errors.Is(sendErr, chatsvc.ErrNoController) {
			t.Fatalf("refused follow-up: %v", sendErr)
		}
	}
}

func TestStopIdleForOwnerStopsAnIdleReviewer(t *testing.T) {
	ctx := context.Background()
	svc, _, _, owner := startIdleStopReviewer(t, "review-idle")
	stopped, err := svc.StopIdleForOwner(ctx, owner)
	if err != nil || !stopped || svc.HasLiveControllerForOwner(owner) {
		t.Fatalf("idle stop: stopped=%v err=%v", stopped, err)
	}
}
