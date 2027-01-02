package sessionmanager

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// assistantHooks lets a marked session start, or refuses it with err.
type assistantHooks struct{ err error }

func (assistantHooks) PromptSection(context.Context, domain.SessionRecord) string { return "" }
func (h assistantHooks) MayStart(context.Context, domain.SessionRecord) error     { return h.err }

func closedChatConfig() ports.SpawnConfig {
	return ports.SpawnConfig{
		ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, RequestedMode: domain.SessionModeChat,
		DisplayName: domain.AssistantDisplayName, DisplayNameExplicit: true, ClosedToolset: true,
	}
}

func TestTheAssistantsChatGetsOnlyTheClosedToolServerOnEveryStartAndRestore(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, _, _ := newChatManager(launcher)
	exe, _ := filepath.Abs("ao-test-binary")
	mgr.executable = func() (string, error) { return exe, nil }
	mgr.runFilePath = "/ao-test/running.json"
	mgr.SetAssistantHooks(assistantHooks{})
	// Computer use on must not add its tools to the assistant.
	mgr.SetComputerUseEnabled(func(context.Context) bool { return true })
	ctx := context.Background()

	rec, _, _, err := mgr.Spawn(ctx, closedChatConfig())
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

func TestAMarkedSessionThatMayNotStartIsNeverLaunchedWithMoreTools(t *testing.T) {
	ctx := context.Background()
	t.Run("the assistant refuses it", func(t *testing.T) {
		launcher := &recordingLauncher{}
		mgr, _, _ := newChatManager(launcher)
		mgr.SetAssistantHooks(assistantHooks{err: errors.New("no")})
		if _, _, _, err := mgr.Spawn(ctx, closedChatConfig()); err == nil {
			t.Fatal("a marked session must not start when the hook refuses it")
		}
		if len(launcher.started) != 0 {
			t.Fatal("nothing may be launched")
		}
	})
	t.Run("no hooks at all", func(t *testing.T) {
		launcher := &recordingLauncher{}
		mgr, _, _ := newChatManager(launcher)
		if _, _, _, err := mgr.Spawn(ctx, closedChatConfig()); err == nil {
			t.Fatal("a marked session must not start without the assistant's hooks")
		}
		if len(launcher.started) != 0 {
			t.Fatal("nothing may be launched")
		}
	})
	t.Run("another harness", func(t *testing.T) {
		launcher := &recordingLauncher{}
		mgr, _, _ := newChatManager(launcher)
		mgr.SetAssistantHooks(assistantHooks{})
		cfg := closedChatConfig()
		cfg.Harness = domain.HarnessCodex
		if _, _, _, err := mgr.Spawn(ctx, cfg); err == nil {
			t.Fatal("only Claude Code can close its toolset")
		}
		if len(launcher.started) != 0 {
			t.Fatal("nothing may be launched")
		}
	})
	t.Run("no way to find the ao program", func(t *testing.T) {
		launcher := &recordingLauncher{}
		mgr, _, _ := newChatManager(launcher)
		mgr.SetAssistantHooks(assistantHooks{})
		mgr.executable = func() (string, error) { return "", errors.New("gone") }
		if _, _, _, err := mgr.Spawn(ctx, closedChatConfig()); err == nil {
			t.Fatal("without the closed tool server the chat must not start with a normal set")
		}
		if len(launcher.started) != 0 {
			t.Fatal("nothing may be launched")
		}
	})
}

func TestASessionNamedLikeTheAssistantButNotMarkedKeepsItsNormalTools(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, _, _ := newChatManager(launcher)
	exe, _ := filepath.Abs("ao-test-binary")
	mgr.executable = func() (string, error) { return exe, nil }
	mgr.SetAssistantHooks(assistantHooks{err: errors.New("must not be asked")})
	cfg := closedChatConfig()
	cfg.ClosedToolset = false
	if _, _, _, err := mgr.Spawn(context.Background(), cfg); err != nil {
		t.Fatalf("an unmarked chat is an ordinary chat: %v", err)
	}
	for _, start := range launcher.started {
		for _, server := range start.MCPServers {
			if server.ClosedToolset {
				t.Fatal("a name alone must not close the toolset")
			}
		}
	}
}

func TestOtherChatsAreNotClosedOff(t *testing.T) {
	mgr, _, _ := newChatManager(&recordingLauncher{})
	exe, _ := filepath.Abs("ao-test-binary")
	mgr.executable = func() (string, error) { return exe, nil }
	mgr.SetAssistantHooks(assistantHooks{})
	servers := mgr.aoMCPServers(context.Background(), domain.HarnessClaudeCode, map[string]string{EnvSessionID: "s1"}, false)
	if len(servers) != 1 || servers[0].ClosedToolset || servers[0].Env[envAssistant] != "" {
		t.Fatalf("an ordinary chat must keep its normal tools: %+v", servers)
	}
}

func TestTheAssistantCannotLeaveChatMode(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, _, _ := newChatManager(launcher)
	mgr.SetAssistantHooks(assistantHooks{})
	ctx := context.Background()
	rec, _, _, err := mgr.Spawn(ctx, closedChatConfig())
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	_, err = mgr.StartInterfaceTransition(ctx, rec.ID, domain.SessionModeTUI, domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
	if !errors.Is(err, ErrAssistantStaysInChat) {
		t.Fatalf("a terminal would drop the closed toolset; got %v", err)
	}
}
