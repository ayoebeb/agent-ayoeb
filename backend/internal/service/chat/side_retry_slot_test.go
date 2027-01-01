package chat_test

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

// stallAfterFirstFailure lets the first failure be written, then holds the
// writer there until released. A user sees that failure the moment it is in
// the store, so this is the moment their retry can arrive.
type stallAfterFirstFailure struct {
	chatsvc.SideStore
	written chan struct{}
	proceed chan struct{}
	calls   atomic.Int64
}

func (s *stallAfterFirstFailure) SetSideFailed(ctx context.Context, id, generation, message string, now time.Time) error {
	err := s.SideStore.SetSideFailed(ctx, id, generation, message, now)
	if s.calls.Add(1) == 1 {
		close(s.written)
		<-s.proceed
	}
	return err
}

// A retry that arrives as soon as a failed restore shows as failed must start a
// new attempt. The failing attempt used to keep its slot for a moment after the
// failure was visible, so that retry found the slot taken, did nothing, and the
// side stayed failed until the user clicked again.
func TestSideRetryRightAfterFailedRestoreStartsNewAttempt(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	main := newFakeConversation()
	var resumeCalls atomic.Int64
	var ids atomic.Int64
	failNow := make(chan struct{})
	driver := &connectedSideForkDriver{}
	driver.start = func(ports.ChatStartConfig) (ports.ChatConversation, error) { return main, nil }
	driver.resume = func(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
		if cfg.SessionID == testSession {
			return main, nil
		}
		if resumeCalls.Add(1) == 1 {
			<-failNow
			return nil, fmt.Errorf("provider offline")
		}
		return newFakeConversation(), nil
	}
	svc := chatsvc.New(chatsvc.Options{Store: st, Sessions: st, Reader: fullSnapshotReader(st), Drivers: fakeRegistry{driver: driver}, AppRunID: "run", NewID: func() string { return fmt.Sprintf("recovery-%d", ids.Add(1)) }, Log: slog.New(slog.DiscardHandler)})
	t.Cleanup(func() { svc.StopAll(ctx) })
	if _, err := svc.Start(ctx, chatsvc.StartConfig{SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex, WorkspacePath: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	if err := svc.InitializeSideChats(ctx); err != nil {
		t.Fatal(err)
	}
	mainRecord, err := st.ConversationForSession(ctx, testSession)
	if err != nil {
		t.Fatal(err)
	}
	side := domain.SideConversation{PolicyVersion: 1, ID: "recovered", SessionID: testSession, MainConversationID: mainRecord.ID, State: "ready"}
	records := []chatsvc.SideRecoveryRecord{{PolicyVersion: 1, Side: side, ProviderHostID: "btw-run-recovered", ProviderForkID: "side-fork", LaunchConfig: json.RawMessage(`{"WorkspacePath":"test-workspace"}`), Generation: "g", Harness: domain.HarnessCodex}}
	if err := svc.RecoverSideChatLaunch(ctx, "run", records); err != nil {
		t.Fatal(err)
	}
	// The first restore waits inside the provider; wrap the store before it fails.
	stall := &stallAfterFirstFailure{written: make(chan struct{}), proceed: make(chan struct{})}
	svc.WrapSideStore(func(inner chatsvc.SideStore) chatsvc.SideStore { stall.SideStore = inner; return stall })
	close(failNow)
	select {
	case <-stall.written:
	case <-time.After(5 * time.Second):
		t.Fatal("the first restore never failed")
	}
	// The failure is in the store now, which is all a user's screen reads.
	retried := make(chan error, 1)
	go func() { retried <- svc.RetrySideConnection(ctx, testSession, side.ID) }()
	// Give the retry the time to run into a slot that is still taken.
	time.Sleep(100 * time.Millisecond)
	close(stall.proceed)
	if err := <-retried; err != nil {
		t.Fatalf("retry: %v", err)
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		snap, err := svc.SideSnapshot(ctx, testSession, side.ID, time.Time{}, 10)
		if err == nil && snap.Side.State == "ready" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the retry was lost: state=%q resume calls=%d", snap.Side.State, resumeCalls.Load())
		}
	}
	if got := resumeCalls.Load(); got != 2 {
		t.Fatalf("resume calls = %d, want 2", got)
	}
}
