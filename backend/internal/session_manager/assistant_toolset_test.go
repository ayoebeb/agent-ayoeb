package sessionmanager

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// assistantByName treats the session named "Assistent" as the assistant's chat.
type assistantByName struct{}

func (assistantByName) PromptSection(context.Context, domain.SessionRecord) string { return "" }
func (assistantByName) IsAssistant(rec domain.SessionRecord) bool {
	return rec.DisplayName == domain.AssistantDisplayName
}

func TestTheAssistantsChatGetsOnlyTheClosedToolServerOnEveryStartAndRestore(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, _, _ := newChatManager(launcher)
	exe, _ := filepath.Abs("ao-test-binary")
	mgr.executable = func() (string, error) { return exe, nil }
	mgr.runFilePath = "/ao-test/running.json"
	mgr.SetAssistantHooks(assistantByName{})
	// Computer use on must not add its tools to the assistant.
	mgr.SetComputerUseEnabled(func(context.Context) bool { return true })
	ctx := context.Background()

	rec, _, _, err := mgr.Spawn(ctx, ports.SpawnConfig{
		ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, RequestedMode: domain.SessionModeChat,
		DisplayName: domain.AssistantDisplayName, DisplayNameExplicit: true,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if _, err := mgr.Kill(ctx, rec.ID); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	if _, err := mgr.RestoreWithMode(ctx, rec.ID); err != nil {
		t.Fatalf("RestoreWithMode: %v", err)
	}
	if len(launcher.started) != 2 {
		t.Fatalf("want a start and a restore, got %d", len(launcher.started))
	}
	for i, start := range launcher.started {
		if len(start.MCPServers) != 1 {
			t.Fatalf("start %d: %d tool servers, want exactly one", i, len(start.MCPServers))
		}
		server := start.MCPServers[0]
		if server.Name != "ao" || !server.ClosedToolset || server.Env[envAssistant] != "1" {
			t.Fatalf("start %d: the tool server is not the closed assistant server: %+v", i, server)
		}
		if _, ok := server.Env[envComputerUse]; ok {
			t.Fatalf("start %d: the assistant must not get computer-use tools", i)
		}
	}
}

func TestOtherChatsAreNotClosedOff(t *testing.T) {
	mgr, _, _ := newChatManager(&recordingLauncher{})
	exe, _ := filepath.Abs("ao-test-binary")
	mgr.executable = func() (string, error) { return exe, nil }
	mgr.SetAssistantHooks(assistantByName{})
	servers := mgr.aoMCPServers(context.Background(), domain.HarnessClaudeCode, map[string]string{EnvSessionID: "s1"}, false)
	if len(servers) != 1 || servers[0].ClosedToolset || servers[0].Env[envAssistant] != "" {
		t.Fatalf("an ordinary chat must keep its normal tools: %+v", servers)
	}
}

func TestTheAssistantCannotLeaveChatMode(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, _, _ := newChatManager(launcher)
	mgr.SetAssistantHooks(assistantByName{})
	ctx := context.Background()
	rec, _, _, err := mgr.Spawn(ctx, ports.SpawnConfig{
		ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, RequestedMode: domain.SessionModeChat,
		DisplayName: domain.AssistantDisplayName, DisplayNameExplicit: true,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	_, err = mgr.StartInterfaceTransition(ctx, rec.ID, domain.SessionModeTUI, domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
	if !errors.Is(err, ErrAssistantStaysInChat) {
		t.Fatalf("a terminal would drop the closed toolset; got %v", err)
	}
}
