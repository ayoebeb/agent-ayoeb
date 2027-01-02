package chat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ToolsetViolation says a chat that must have no tools reported some. Nothing was
// sent to it.
type ToolsetViolation struct{ Found string }

func (e ToolsetViolation) Error() string { return "the chat has tools it may not have: " + e.Found }

// harnessAuditServer is the harness adapter's own in-process server that reports
// changed files; it offers one read-only report tool and is not a tool of the chat.
const harnessAuditServer = "claude_agent_acp"

// CheckNoTools is the start check of a chat with no tools at all: it accepts an empty
// tool list and no tool server, apart from the harness adapter's own report tool.
func CheckNoTools(tools, servers []string) error {
	var extra []string
	for _, tool := range tools {
		if !strings.HasPrefix(tool, "mcp__"+harnessAuditServer+"__") {
			extra = append(extra, tool)
		}
	}
	for _, server := range servers {
		if server != harnessAuditServer {
			extra = append(extra, "server "+server)
		}
	}
	if len(extra) == 0 {
		return nil
	}
	sort.Strings(extra)
	if len(extra) > 8 {
		extra = append(extra[:8], fmt.Sprintf("and %d more", len(extra)-8))
	}
	return ToolsetViolation{Found: strings.Join(extra, ", ")}
}

// RunNoToolsTask runs one short, ephemeral chat with no tool at all (not even a tool
// server), the way RunBackgroundTask runs a text-only one, with one more rule: what
// the session reports it has is checked before anything but the neutral warm-up goes
// in. The warm-up turn carries no outside text; it is what makes the provider report
// its tools. If the report is missing or not empty, the chat is ended and the prompt is
// never sent. The prompt is sent as data, after the system prompt, as in RunBackgroundTask.
func (s *Service) RunNoToolsTask(ctx context.Context, harness domain.AgentHarness, cfg ports.ChatStartConfig, prompt string) (_ string, err error) {
	if strings.TrimSpace(prompt) == "" {
		return "", errors.New("no-tools task prompt is empty")
	}
	if s.newID == nil {
		return "", errors.New("no-tools task id factory is unavailable")
	}
	driver, err := s.drivers.Driver(harness)
	if err != nil {
		return "", fmt.Errorf("no-tools task driver for %s: %w", harness, err)
	}
	var mu sync.Mutex
	var reported, tools, servers = false, []string(nil), []string(nil)
	cfg.SessionID = domain.SessionID("background-" + s.newID())
	cfg.ProviderScopeID = s.newID()
	cfg.ProviderIDsScoped = true
	cfg.Ephemeral = true
	cfg.Effort = ""
	cfg.ReadOnly = true
	cfg.DisableNetwork = true
	cfg.DisableTools = true
	cfg.NoTools = true
	cfg.MCPServers = nil
	cfg.OnToolset = func(t, sv []string) {
		mu.Lock()
		defer mu.Unlock()
		reported, tools, servers = true, t, sv
	}
	conversation, err := driver.Start(ctx, cfg)
	if err != nil {
		return "", fmt.Errorf("start no-tools %s task: %w", harness, err)
	}
	defer func() {
		if cleanupErr := cleanupUnpublishedConversation(conversation, true); err == nil && cleanupErr != nil {
			err = fmt.Errorf("stop no-tools %s task: %w", harness, cleanupErr)
		}
	}()

	if _, err := runBackgroundTurn(ctx, harness, conversation, "Reply with the single word OK."); err != nil {
		return "", err
	}
	mu.Lock()
	ok, foundTools, foundServers := reported, tools, servers
	mu.Unlock()
	if !ok {
		return "", ports.ErrNoToolsUnchecked
	}
	if err := CheckNoTools(foundTools, foundServers); err != nil {
		return "", err
	}

	if instructions := strings.TrimSpace(cfg.SystemPrompt); instructions != "" {
		input, _ := json.Marshal(prompt)
		prompt = instructions + "\n\nInput data (JSON string):\n" + string(input)
	}
	return runBackgroundTurn(ctx, harness, conversation, prompt)
}
