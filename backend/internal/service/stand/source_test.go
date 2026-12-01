package stand_test

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

// chatOrchestrator replaces the fixture's orchestrator with one that has a chat.
func (f *fixture) chatOrchestrator() {
	f.t.Helper()
	f.terminate(f.orch)
	rec, err := f.store.CreateSession(context.Background(), domain.SessionRecord{
		ProjectID: "mer", Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: f.now}, CreatedAt: f.now, UpdatedAt: f.now,
	})
	if err != nil {
		f.t.Fatalf("seed chat orchestrator: %v", err)
	}
	f.orch = rec
}

// chat is the orchestrator's project conversation, in which turns are run.
type chat struct {
	f    *fixture
	id   string
	next int
}

func (f *fixture) chat(session domain.SessionRecord) *chat {
	f.t.Helper()
	ctx := context.Background()
	conversation, err := f.store.CreateConversation(ctx, "conv-1", domain.ConversationScopeProject, session.ProjectID, session.ID, f.now)
	if err != nil {
		f.t.Fatalf("create conversation: %v", err)
	}
	if err := f.store.ClaimChatControllerGeneration(ctx, session.ID, "gen-1"); err != nil {
		f.t.Fatalf("claim controller: %v", err)
	}
	return &chat{f: f, id: conversation.ID}
}

// send records a message, which is a queued turn until it is run.
func (c *chat) send(turn string) {
	c.f.t.Helper()
	c.next++
	c.f.now = c.f.now.Add(1)
	if _, err := c.f.store.AppendUserMessage(context.Background(), c.id, c.f.orch.ID, "gen-1", domain.ConversationMessage{
		ID: "message-" + turn, ClientMessageID: turn, Text: turn, Origin: domain.MessageOriginHuman,
	}, turn, c.f.now); err != nil {
		c.f.t.Fatalf("send %s: %v", turn, err)
	}
}

func (c *chat) run(turn string) {
	c.f.t.Helper()
	if err := c.f.store.BindTurnToProvider(context.Background(), turn, "provider-"+turn, c.f.now); err != nil {
		c.f.t.Fatalf("run %s: %v", turn, err)
	}
}

func (c *chat) settle(turn string) {
	c.f.t.Helper()
	if err := c.f.store.SettleTurn(context.Background(), c.id, "provider-"+turn, domain.TurnStateCompleted, "", c.f.now); err != nil {
		c.f.t.Fatalf("settle %s: %v", turn, err)
	}
}

func (f *fixture) wantSource(id string, session domain.SessionID, turn string) {
	f.t.Helper()
	for _, item := range f.items() {
		if item.ID != id {
			continue
		}
		if item.SourceSessionID != session || item.SourceTurnID != turn {
			f.t.Fatalf("%s source = (%q, %q), want (%q, %q)", id, item.SourceSessionID, item.SourceTurnID, session, turn)
		}
		return
	}
	f.t.Fatalf("no item %s", id)
}

func TestSourceIsTheTurnThatLastChangedTheCard(t *testing.T) {
	f := newFixture(t)
	f.chatOrchestrator()
	c := f.chat(f.orch)
	c.send("turn-1")
	c.run("turn-1")
	// A message typed meanwhile waits its turn; it is not what runs.
	c.send("turn-2")

	item, _ := f.set(merge())
	if item.SourceSessionID != f.orch.ID || item.SourceTurnID != "turn-1" {
		t.Fatalf("source on set = (%q, %q)", item.SourceSessionID, item.SourceTurnID)
	}
	f.wantSource("merge-42", f.orch.ID, "turn-1")

	c.settle("turn-1")
	c.run("turn-2")
	// Restating the same card is not a new explanation.
	if _, outcome := f.set(merge()); outcome != stand.SetUnchanged {
		t.Fatalf("outcome = %s", outcome)
	}
	f.wantSource("merge-42", f.orch.ID, "turn-1")

	changed := merge()
	changed.Detail = "A review asked for one change."
	f.set(changed)
	f.wantSource("merge-42", f.orch.ID, "turn-2")

	// The question card of notify-user keeps its source the same way.
	if err := f.svc.WaitDeclared(context.Background(), f.orch, "Which database?"); err != nil {
		t.Fatalf("declare: %v", err)
	}
	f.wantSource(f.questionID(), f.orch.ID, "turn-2")
}

func TestSourceWithoutAChatTurnIsOnlyTheSession(t *testing.T) {
	f := newFixture(t)
	f.chatOrchestrator()
	f.set(merge())
	// A terminal orchestrator has no conversation.
	f.wantSource("merge-42", f.orch.ID, "")

	c := f.chat(f.orch)
	c.send("turn-1")
	c.run("turn-1")
	c.settle("turn-1")
	changed := merge()
	changed.Detail = "Set between turns."
	f.set(changed)
	f.wantSource("merge-42", f.orch.ID, "")
}

func TestSourceFollowsTheChatToAReplacementOrchestrator(t *testing.T) {
	f := newFixture(t)
	f.chatOrchestrator()
	c := f.chat(f.orch)
	c.send("turn-1")
	c.run("turn-1")
	f.set(merge())
	c.settle("turn-1")

	first := f.orch
	f.chatOrchestrator()
	next := f.orch
	// Before the project chat moves, the explanation is still in the old session.
	f.wantSource("merge-42", first.ID, "turn-1")
	if got := f.items()[0].SessionID; got != next.ID {
		t.Fatalf("owner = %s, want %s", got, next.ID)
	}
	if _, err := f.store.CreateConversation(context.Background(), "conv-2", domain.ConversationScopeProject, "mer", next.ID, f.now); err != nil {
		t.Fatalf("take over the project chat: %v", err)
	}
	f.wantSource("merge-42", next.ID, "turn-1")
}
