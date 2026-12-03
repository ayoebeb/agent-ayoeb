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

type idleReviewer struct {
	svc      *chatsvc.Service
	st       *store.Store
	provider *hibernationConversation
	owner    domain.ConversationOwner
	// hostErr fails the next confirmation that the persistent host exited.
	hostErr   error
	hostStops []domain.SessionID
}

func startIdleStopReviewer(t *testing.T, reviewID string) *idleReviewer {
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
	r := &idleReviewer{st: st, provider: &hibernationConversation{fakeConversation: provider}}
	svc := chatsvc.New(chatsvc.Options{Store: st, Sessions: st, Reader: fullSnapshotReader(st), Log: slog.New(slog.DiscardHandler),
		NewID:   func() string { return fmt.Sprintf("%s-%d", reviewID, ids.Add(1)) },
		Drivers: fakeRegistry{driver: fakeDriver{conv: r.provider}},
		StopProviderHost: func(_ context.Context, id domain.SessionID) error {
			r.hostStops = append(r.hostStops, id)
			err := r.hostErr
			r.hostErr = nil
			return err
		}})
	t.Cleanup(func() { svc.StopAll(context.Background()) })
	owner := domain.ReviewConversationOwner(reviewID)
	if _, err := svc.Start(ctx, chatsvc.StartConfig{Owner: owner, SessionID: testSession, ProjectID: testProject,
		Harness: domain.HarnessCodex, WorkspacePath: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	r.svc, r.owner = svc, owner
	return r
}

// quietCutoff counts every turn so far as old enough.
func quietCutoff() time.Time { return time.Now().Add(time.Hour) }

func TestStopIdleForOwnerKeepsAReviewerThatAcceptedAFollowUp(t *testing.T) {
	ctx := context.Background()
	r := startIdleStopReviewer(t, "review-followup")
	if _, err := r.svc.SendForOwner(ctx, r.owner, ports.ChatUserMessage{Text: "why did you approve?"}); err != nil {
		t.Fatal(err)
	}
	stopped, err := r.svc.StopIdleForOwner(ctx, r.owner, quietCutoff())
	if err != nil || stopped || !r.svc.HasLiveControllerForOwner(r.owner) {
		t.Fatalf("idle stop with a running follow-up: stopped=%v err=%v", stopped, err)
	}
}

func TestStopIdleForOwnerKeepsAReviewerWithARecentTurn(t *testing.T) {
	ctx := context.Background()
	r := startIdleStopReviewer(t, "review-recent")
	turn, err := r.svc.SendForOwner(ctx, r.owner, ports.ChatUserMessage{Text: "and the tests?"})
	if err != nil {
		t.Fatal(err)
	}
	r.provider.emit(ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: turn.ProviderTurnID,
		TurnState: domain.TurnStateCompleted})
	conversation, err := r.st.ConversationForReview(ctx, r.owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	awaitStoreSnapshot(t, r.st, conversation.ID, func(s store.ConversationSnapshot) bool {
		return len(s.Turns) == 1 && s.Turns[0].State == domain.TurnStateCompleted
	})
	stopped, err := r.svc.StopIdleForOwner(ctx, r.owner, time.Now().Add(-10*time.Minute))
	if err != nil || stopped {
		t.Fatalf("idle stop right after a turn: stopped=%v err=%v", stopped, err)
	}
}

func TestStopIdleForOwnerKeepsAReviewerWithABackgroundTerminal(t *testing.T) {
	r := startIdleStopReviewer(t, "review-background")
	r.provider.backgroundRunning = true
	stopped, err := r.svc.StopIdleForOwner(context.Background(), r.owner, quietCutoff())
	if err != nil || stopped || !r.svc.HasLiveControllerForOwner(r.owner) || r.provider.calls.Load() != 0 {
		t.Fatalf("idle stop with background work: stopped=%v err=%v", stopped, err)
	}
}

// Whichever side wins, a follow-up is either refused or kept; it is never
// accepted and then ended by the stop.
func TestStopIdleForOwnerRacingAFollowUpNeverLosesIt(t *testing.T) {
	for i := range 20 {
		ctx := context.Background()
		r := startIdleStopReviewer(t, fmt.Sprintf("review-race-%d", i))
		var (
			wg      sync.WaitGroup
			sendErr error
			stopped bool
			stopErr error
		)
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, sendErr = r.svc.SendForOwner(ctx, r.owner, ports.ChatUserMessage{Text: "one more thing"})
		}()
		go func() {
			defer wg.Done()
			stopped, stopErr = r.svc.StopIdleForOwner(ctx, r.owner, quietCutoff())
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

func TestStopIdleForOwnerHibernatesAnIdleReviewer(t *testing.T) {
	ctx := context.Background()
	r := startIdleStopReviewer(t, "review-idle")
	stopped, err := r.svc.StopIdleForOwner(ctx, r.owner, quietCutoff())
	if err != nil || !stopped || r.svc.HasLiveControllerForOwner(r.owner) {
		t.Fatalf("idle stop: stopped=%v err=%v", stopped, err)
	}
	if r.provider.calls.Load() != 1 || len(r.hostStops) != 1 || r.hostStops[0] != "review-review-idle" {
		t.Fatalf("hibernate calls=%d host stops=%v", r.provider.calls.Load(), r.hostStops)
	}
	if _, err := r.svc.SendForOwner(ctx, r.owner, ports.ChatUserMessage{Text: "still there?"}); !errors.Is(err, chatsvc.ErrNoController) {
		t.Fatalf("send after the stop: %v", err)
	}
}

func TestStopIdleForOwnerRetriesAHostThatDidNotExit(t *testing.T) {
	ctx := context.Background()
	r := startIdleStopReviewer(t, "review-stuck")
	r.hostErr = errors.New("shutdown handshake timed out")
	stopped, err := r.svc.StopIdleForOwner(ctx, r.owner, quietCutoff())
	if err == nil || stopped {
		t.Fatalf("a host that did not exit counted as stopped: stopped=%v err=%v", stopped, err)
	}
	// The controller is already gone; the next sweep still confirms the host.
	stopped, err = r.svc.StopIdleForOwner(ctx, r.owner, quietCutoff())
	if err != nil || !stopped || len(r.hostStops) != 2 {
		t.Fatalf("retry: stopped=%v err=%v host stops=%v", stopped, err, r.hostStops)
	}
}
