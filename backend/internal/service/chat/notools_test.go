package chat_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

// reportingConversation reports its tools when the first turn starts, as the provider
// does on its init message, and answers every turn.
type reportingConversation struct {
	*terminatingConversation
	report func()
	turns  int
}

func (c *reportingConversation) StartDeferredTurn(providerTurnID string) error {
	c.turns++
	if c.turns == 1 && c.report != nil {
		c.report()
	}
	c.emit(
		ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: providerTurnID, Text: "OK"},
		ports.ChatEvent{Kind: ports.ChatEventTurnCompleted, ProviderTurnID: providerTurnID, TurnState: domain.TurnStateCompleted},
	)
	return nil
}
func (*reportingConversation) DiscardDeferredTurn(string) {}

func noToolsRig(report func(cfg *ports.ChatStartConfig)) (*chatsvc.Service, *reportingConversation) {
	conversation := &reportingConversation{terminatingConversation: &terminatingConversation{fakeConversation: newFakeConversation()}}
	started := &ports.ChatStartConfig{}
	conversation.report = func() {
		if report != nil && started.OnToolset != nil {
			report(started)
		}
	}
	return chatsvc.New(chatsvc.Options{
		Drivers: fakeRegistry{driver: fakeDriver{conv: conversation, startCfg: started}},
		NewID:   func() string { return "task" },
	}), conversation
}

func TestNoToolsTaskSendsTheTextOnlyAfterAnEmptyReport(t *testing.T) {
	service, conversation := noToolsRig(func(cfg *ports.ChatStartConfig) {
		cfg.OnToolset(nil, []string{"claude_agent_acp"})
	})
	out, err := service.RunNoToolsTask(context.Background(), domain.HarnessClaudeCode, ports.ChatStartConfig{SystemPrompt: "classify"}, "a mail")
	if err != nil || out != "OK" {
		t.Fatalf("RunNoToolsTask = %q, %v", out, err)
	}
	messages := conversation.sentMessages()
	if len(messages) != 2 || strings.Contains(messages[0].Text, "a mail") || !strings.Contains(messages[1].Text, `"a mail"`) {
		t.Fatalf("the mail text must only be in the second message: %#v", messages)
	}
	if !conversation.terminated.Load() {
		t.Fatal("the chat was not ended")
	}
}

func TestNoToolsTaskAsksForNoToolsAndNoServers(t *testing.T) {
	conversation := &reportingConversation{terminatingConversation: &terminatingConversation{fakeConversation: newFakeConversation()}}
	started := &ports.ChatStartConfig{}
	conversation.report = func() { started.OnToolset(nil, nil) }
	service := chatsvc.New(chatsvc.Options{Drivers: fakeRegistry{driver: fakeDriver{conv: conversation, startCfg: started}}, NewID: func() string { return "t" }})
	cfg := ports.ChatStartConfig{MCPServers: []ports.ChatMCPServerConfig{{Name: "ao"}}}
	if _, err := service.RunNoToolsTask(context.Background(), domain.HarnessClaudeCode, cfg, "x"); err != nil {
		t.Fatal(err)
	}
	if !started.NoTools || !started.DisableTools || len(started.MCPServers) != 0 || started.OnToolset == nil {
		t.Fatalf("start config = %#v", started)
	}
}

func TestNoToolsTaskSendsNothingWhenTheChatHasATool(t *testing.T) {
	for name, report := range map[string]func(cfg *ports.ChatStartConfig){
		"a tool":   func(cfg *ports.ChatStartConfig) { cfg.OnToolset([]string{"Bash"}, nil) },
		"a server": func(cfg *ports.ChatStartConfig) { cfg.OnToolset(nil, []string{"mail"}) },
		"an ao tool": func(cfg *ports.ChatStartConfig) {
			cfg.OnToolset([]string{"mcp__ao__assistant_read"}, []string{"ao"})
		},
	} {
		service, conversation := noToolsRig(report)
		_, err := service.RunNoToolsTask(context.Background(), domain.HarnessClaudeCode, ports.ChatStartConfig{}, "secret mail text")
		var violation chatsvc.ToolsetViolation
		if !errors.As(err, &violation) {
			t.Fatalf("%s: err = %v", name, err)
		}
		for _, m := range conversation.sentMessages() {
			if strings.Contains(m.Text, "secret mail text") {
				t.Fatalf("%s: the mail text reached a chat with tools", name)
			}
		}
		if !conversation.terminated.Load() {
			t.Fatalf("%s: the chat was not ended", name)
		}
	}
}

func TestNoToolsTaskSendsNothingWhenTheChatNeverReports(t *testing.T) {
	service, conversation := noToolsRig(nil)
	_, err := service.RunNoToolsTask(context.Background(), domain.HarnessClaudeCode, ports.ChatStartConfig{}, "secret mail text")
	if !errors.Is(err, ports.ErrNoToolsUnchecked) {
		t.Fatalf("err = %v", err)
	}
	for _, m := range conversation.sentMessages() {
		if strings.Contains(m.Text, "secret mail text") {
			t.Fatal("the mail text reached a chat that was never checked")
		}
	}
}
