package store_test

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestAgentStopMarkKeepsTheNewestStop(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, err := s.CreateSession(ctx, sampleRecord("mer"))
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	if _, ok, err := s.AgentStopMark(ctx, rec.ID); err != nil || ok {
		t.Fatalf("mark before any stop: ok=%v err=%v", ok, err)
	}
	first := time.Now().UTC().Truncate(time.Second)
	if err := s.MarkAgentStop(ctx, rec.ID, first, "exit-agent"); err != nil {
		t.Fatal(err)
	}
	second := first.Add(time.Hour)
	if err := s.MarkAgentStop(ctx, rec.ID, second, "update"); err != nil {
		t.Fatal(err)
	}
	at, ok, err := s.AgentStopMark(ctx, rec.ID)
	if err != nil || !ok || !at.Equal(second) {
		t.Fatalf("mark = %v ok=%v err=%v, want %v", at, ok, err, second)
	}
}

func TestListWatchedWorkerIDsReturnsLiveStoppedAndWaitingWorkers(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	create := func(mutate func(*domain.SessionRecord)) domain.SessionID {
		rec := sampleRecord("mer")
		mutate(&rec)
		out, err := s.CreateSession(ctx, rec)
		if err != nil {
			t.Fatalf("create session: %v", err)
		}
		return out.ID
	}
	exited := create(func(r *domain.SessionRecord) { r.Activity.State = domain.ActivityExited })
	idle := create(func(r *domain.SessionRecord) { r.Activity.State = domain.ActivityIdle })
	waiting := create(func(r *domain.SessionRecord) { r.Activity.State = domain.ActivityWaitingInput })
	blocked := create(func(r *domain.SessionRecord) { r.Activity.State = domain.ActivityBlocked })
	create(func(r *domain.SessionRecord) { r.Activity.State = domain.ActivityActive })
	create(func(r *domain.SessionRecord) { r.Activity.State = domain.ActivityExited; r.IsTerminated = true })
	create(func(r *domain.SessionRecord) {
		r.Kind = domain.KindOrchestrator
		r.Activity.State = domain.ActivityExited
	})

	got, err := s.ListWatchedWorkerIDs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	want := []domain.SessionID{exited, idle, waiting, blocked}
	slices.Sort(want)
	slices.Sort(got)
	if !slices.Equal(got, want) {
		t.Fatalf("watched = %v, want %v", got, want)
	}
}

func TestListPendingPromptsReturnsOnlyOpenRequests(t *testing.T) {
	s, session, conversation := conversationFixture(t)
	ctx := context.Background()
	add := func(id, requestID string, kind domain.ActivityKind, status domain.ActivityStatus, detail string) {
		t.Helper()
		if err := s.UpsertActivity(ctx, conversation, "", domain.ConversationActivity{
			ID: id, Kind: kind, Status: status, Summary: id, RequestID: requestID,
			ProviderItemID: id, Detail: []byte(detail),
		}, histClock); err != nil {
			t.Fatalf("upsert %s: %v", id, err)
		}
	}
	add("open", "req-1", domain.ActivityKindApproval, domain.ActivityStatusPending,
		`{"toolName":"Bash","input":{"command":"node -e 1"},"decisions":[{"id":"allow"}]}`)
	add("answered", "req-2", domain.ActivityKindApproval, domain.ActivityStatusResolved, `{}`)
	add("question", "req-3", domain.ActivityKindUserInput, domain.ActivityStatusPending, `{"url":"https://example.com"}`)

	got, err := s.ListPendingPrompts(ctx, session)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].RequestID != "req-1" || got[0].Tool != "Bash" || got[0].Target != "node -e 1" ||
		!slices.Equal(got[0].Decisions, []string{"allow"}) || !got[0].Since.Equal(histClock) ||
		got[1].RequestID != "req-3" || !got[1].Question || got[1].Target != "https://example.com" {
		t.Fatalf("pending = %+v", got)
	}
}
