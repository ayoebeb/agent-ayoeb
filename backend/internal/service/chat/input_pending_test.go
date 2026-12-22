package chat_test

import (
	"context"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

func TestControllerRemembersAQuestionUntilItIsAnswered(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	conv.emit(ports.ChatEvent{Kind: ports.ChatEventInputRequested, ProviderTurnID: "provider-turn-1",
		ProviderItemID: "input", RequestID: "input", Input: &ports.ChatInputRequest{Mode: ports.ChatInputModeForm, Message: "Choose a value"}})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Activities) != 0 && s.Activities[len(s.Activities)-1].Status == domain.ActivityStatusPending
	})
	asked, ok := h.ctrl.PendingInput("input")
	if !ok || asked.Message != "Choose a value" {
		t.Fatalf("PendingInput = %+v, %v; want the question the provider asked", asked, ok)
	}
	if _, ok := h.ctrl.PendingInput("another"); ok {
		t.Fatal("PendingInput invented a question for an unknown request")
	}

	conv.emit(ports.ChatEvent{Kind: ports.ChatEventInputResolved, ProviderTurnID: "provider-turn-1", RequestID: "input"})
	h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
		return len(s.Activities) != 0 && s.Activities[len(s.Activities)-1].Status != domain.ActivityStatusPending
	})
	if _, ok := h.ctrl.PendingInput("input"); ok {
		t.Fatal("an answered question is still remembered")
	}
}

// ResolveInput lets the hibernation test conversation answer a structured question.
func (c *hibernationConversation) ResolveInput(context.Context, string, ports.ChatInputResponse) error {
	return nil
}

type inputRecorderSpy struct {
	mu    sync.Mutex
	calls [][4]string
}

func (r *inputRecorderSpy) RecordAnswer(_ context.Context, project, session, question, answer string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, [4]string{project, session, question, answer})
}

func (r *inputRecorderSpy) got() [][4]string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([][4]string(nil), r.calls...)
}

func TestAnsweringAQuestionFormIsLearned(t *testing.T) {
	h, conv := settledHibernationHarness(t, domain.TurnStateCompleted)
	spy := &inputRecorderSpy{}
	h.svc.SetInputAnswerRecorder(spy)
	ask := func(id string) {
		conv.emit(ports.ChatEvent{Kind: ports.ChatEventInputRequested, ProviderTurnID: "provider-turn-1",
			ProviderItemID: id, RequestID: id, Input: &ports.ChatInputRequest{
				Mode: ports.ChatInputModeForm, Message: "Patch or refactor?",
				Schema: map[string]any{"properties": map[string]any{"approach": map[string]any{"title": "Approach"}}},
			}})
		h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool {
			for _, a := range s.Activities {
				if a.RequestID == id && a.Status == domain.ActivityStatusPending {
					return true
				}
			}
			return false
		})
	}

	ask("declined")
	if err := h.svc.ResolveInput(context.Background(), testSession, "declined", ports.ChatInputResponse{Action: ports.ChatInputActionDecline}); err != nil {
		t.Fatal(err)
	}
	if calls := spy.got(); len(calls) != 0 {
		t.Fatalf("a declined form was learned: %v", calls)
	}

	ask("accepted")
	response := ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: map[string]any{"approach": "patch"}}
	if err := h.svc.ResolveInput(context.Background(), testSession, "accepted", response); err != nil {
		t.Fatal(err)
	}
	calls := spy.got()
	if len(calls) != 1 || calls[0] != [4]string{string(testProject), string(testSession), "Patch or refactor?", "patch"} {
		t.Fatalf("learned = %v, want the project, session, question and the owner's choice", calls)
	}
}
