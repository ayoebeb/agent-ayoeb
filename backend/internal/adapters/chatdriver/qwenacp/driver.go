// Package qwenacp binds the user's own Qwen Code installation to AO's reusable
// ACP Chat transport.
package qwenacp

import (
	"context"
	"log/slog"
	"runtime"
	"strings"
	"unicode/utf16"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/qwen"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/nativeacp"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// New launches `qwen --acp` from the binary resolved by the Qwen Code agent
// plugin. Login, models, settings, and updates stay with the user's install.
func New(plugin nativeacp.Plugin, log *slog.Logger) ports.ChatDriver {
	return newDriver(plugin, versionProbe, log)
}

func newDriver(plugin nativeacp.Plugin, probe nativeacp.VersionProbe, log *slog.Logger) ports.ChatDriver {
	return nativeacp.New(plugin, nativeacp.Config{
		Harness:         domain.HarnessQwen,
		Configure:       configure,
		SessionPreamble: sessionPreamble,
		SessionMode:     sessionMode,
		SessionOptions:  sessionOptions,
		VersionProbe:    probe,
		// The whole system prompt goes in argv, which qwen.cmd cannot take.
		BypassNpmShim: true,
		Capabilities: ports.ChatCapabilities{
			// Qwen enforces approval modes over session/request_permission.
			ports.ChatCapabilityApprovals: true,
		},
	}, log)
}

func configure(_ context.Context, cfg acpdriver.LaunchConfig) ([]string, map[string]string, error) {
	args := []string{"--acp"}
	qwen.AppendSessionFlags(&args, cfg.Permissions, cfg.Model)
	if prompt := strings.TrimSpace(cfg.SystemPrompt); prompt != "" && promptFitsArgv(prompt, runtime.GOOS) {
		args = append(args, "--append-system-prompt", prompt)
	}
	return args, nil, nil
}

// maxWindowsPromptUnits leaves about 4,700 of the 32,767 UTF-16 units Windows
// allows on a command line for the program paths and other arguments. AO's chat
// host and Qwen's own launcher each start a child with the same prompt.
const maxWindowsPromptUnits = 28_000

// promptFitsArgv reports whether prompt can travel as a launch argument. A
// prompt carrying a handoff note can pass Windows' limit, and Qwen Code has no
// flag that appends a system prompt from a file.
func promptFitsArgv(prompt, goos string) bool {
	if goos != "windows" {
		return true
	}
	// Escaping adds at most one backslash per quote or backslash.
	escapes := strings.Count(prompt, `"`) + strings.Count(prompt, `\`)
	return len(utf16.Encode([]rune(prompt)))+escapes <= maxWindowsPromptUnits
}

// sessionPreamble sends the instructions ahead of the first prompt when they
// are too long for configure to pass as an argument.
func sessionPreamble(cfg acpdriver.LaunchConfig) []acpsdk.ContentBlock {
	return preambleFor(strings.TrimSpace(cfg.SystemPrompt), runtime.GOOS)
}

func preambleFor(prompt, goos string) []acpsdk.ContentBlock {
	if prompt == "" || promptFitsArgv(prompt, goos) {
		return nil
	}
	return []acpsdk.ContentBlock{acpsdk.TextBlock(
		"Standing instructions from Agent Orchestrator. Follow them for this whole session:\n" +
			"<ao_standing_instructions>\n" + prompt + "\n</ao_standing_instructions>",
	)}
}

// sessionMode maps AO's permission vocabulary onto Qwen Code's ACP mode ids.
// Qwen's own default is auto, so AO's default selects Ask Permissions.
func sessionMode(permission ports.PermissionMode) string {
	switch ports.NormalizePermissionMode(permission) {
	case ports.PermissionModeDefault:
		return "default"
	case ports.PermissionModeAcceptEdits:
		return "auto-edit"
	case ports.PermissionModeAuto:
		return "auto"
	case ports.PermissionModeBypassPermissions:
		return "yolo"
	default:
		return ""
	}
}

func sessionOptions(settings ports.ChatTurnSettings) []acpdriver.SessionOption {
	if model := strings.TrimSpace(settings.Model); model != "" {
		return []acpdriver.SessionOption{{ID: "model", Value: model}}
	}
	return nil
}
