package claudeacp

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
)

func sessionOptions(t *testing.T, cfg acpdriver.LaunchConfig) map[string]any {
	t.Helper()
	meta := claudeSessionMeta(cfg)
	// Through JSON, as the adapter receives it.
	raw, err := json.Marshal(meta)
	if err != nil {
		t.Fatal(err)
	}
	var decoded struct {
		ClaudeCode struct {
			Options         map[string]any      `json:"options"`
			EmitRawMessages []map[string]string `json:"emitRawSDKMessages"`
		} `json:"claudeCode"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.ClaudeCode.Options == nil {
		decoded.ClaudeCode.Options = map[string]any{}
	}
	decoded.ClaudeCode.Options["_raw"] = decoded.ClaudeCode.EmitRawMessages
	return decoded.ClaudeCode.Options
}

// The real launch options of a closed session: each one is a switch of the
// Claude Agent SDK (claude-agent-acp 0.70, agent-sdk 0.3.232) that keeps one
// kind of extra tool out. See applyClosedToolset.
func TestClosedSessionLaunchOptionsCloseEveryDoor(t *testing.T) {
	options := sessionOptions(t, acpdriver.LaunchConfig{ClosedToolset: true})
	wantEmpty := func(key string) {
		t.Helper()
		list, ok := options[key].([]any)
		if !ok || len(list) != 0 {
			t.Errorf("%s = %#v, want an empty list", key, options[key])
		}
	}
	wantEmpty("tools")          // no built-in tool: no shell, no file tools, no web
	wantEmpty("settingSources") // no user/project/local settings: no plugins, hooks, skills, permission rules, default mode
	wantEmpty("skills")
	wantEmpty("plugins")
	if options["strictMcpConfig"] != true {
		t.Error("strictMcpConfig must be on: no MCP server of the user, a project or a plugin")
	}
	if !reflect.DeepEqual(options["allowedTools"], []any{"mcp__ao__*"}) {
		t.Errorf("allowedTools = %#v, want only the ao server", options["allowedTools"])
	}
	env, _ := options["env"].(map[string]any)
	if env["ENABLE_CLAUDEAI_MCP_SERVERS"] != "false" {
		t.Errorf("account connectors are not switched off: env = %#v", env)
	}
	extra, _ := options["extraArgs"].(map[string]any)
	if _, ok := extra["disable-slash-commands"]; !ok {
		t.Errorf("slash commands are not disabled: %#v", extra)
	}
	// The harness must also report its tools so AO can check them.
	raw, _ := options["_raw"].([]map[string]string)
	var hasInit bool
	for _, m := range raw {
		hasInit = hasInit || m["type"] == "system" && m["subtype"] == "init"
	}
	if !hasInit {
		t.Errorf("the init message is not requested: %#v", options["_raw"])
	}
	// A closed session never turns any of it around: no option that would
	// mention a bypass or another tool server.
	for _, key := range []string{"mcpServers", "permissionMode", "disallowedTools", "canUseTool", "agents", "hooks"} {
		if _, ok := options[key]; ok {
			t.Errorf("unexpected option %s in a closed session", key)
		}
	}
}

func TestOrdinarySessionsKeepTheirTools(t *testing.T) {
	options := sessionOptions(t, acpdriver.LaunchConfig{})
	for _, key := range []string{"tools", "strictMcpConfig", "settingSources", "allowedTools", "skills", "plugins", "extraArgs"} {
		if _, ok := options[key]; ok {
			t.Errorf("an ordinary chat got the closed-toolset option %s", key)
		}
	}
	raw, _ := options["_raw"].([]map[string]string)
	for _, m := range raw {
		if m["subtype"] == "init" {
			t.Error("an ordinary chat does not need the init report")
		}
	}
}

// AO_LIVE_CLAUDE_CLOSED=1 runs the installed claude with the flags that the
// launch options above become, next to a plain run, and compares what each
// session reports it can use. It starts the CLI, reads its init message and
// stops it; it sends nothing to the model. Skipped by default.
func TestLiveClaudeReportsNoToolsAndNoServersWhenClosed(t *testing.T) {
	if os.Getenv("AO_LIVE_CLAUDE_CLOSED") != "1" {
		t.Skip("set AO_LIVE_CLAUDE_CLOSED=1 to run against the installed claude")
	}
	binary, err := exec.LookPath("claude")
	if err != nil {
		t.Skip("claude is not installed")
	}
	init := func(extra []string, env ...string) (tools, servers []string) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		args := append([]string{"-p", "hi", "--output-format", "stream-json", "--verbose", "--model", "sonnet"}, extra...)
		cmd := exec.CommandContext(ctx, binary, args...)
		cmd.Dir = t.TempDir()
		cmd.Env = append(os.Environ(), env...)
		cmd.Stdin = strings.NewReader("")
		out, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
		scanner := bufio.NewScanner(out)
		scanner.Buffer(make([]byte, 1<<20), 16<<20)
		for scanner.Scan() {
			var msg struct {
				Type, Subtype string
				Tools         []string `json:"tools"`
				MCPServers    []struct {
					Name string `json:"name"`
				} `json:"mcp_servers"`
			}
			if json.Unmarshal(scanner.Bytes(), &msg) != nil || msg.Type != "system" || msg.Subtype != "init" {
				continue
			}
			for _, s := range msg.MCPServers {
				servers = append(servers, s.Name)
			}
			return msg.Tools, servers
		}
		t.Fatal("no init message")
		return nil, nil
	}
	plainTools, plainServers := init(nil)
	t.Logf("plain session: %d tools, servers %v", len(plainTools), plainServers)
	tools, servers := init([]string{"--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands"},
		"ENABLE_CLAUDEAI_MCP_SERVERS=false")
	if len(tools) != 0 || len(servers) != 0 {
		t.Fatalf("a closed session still reports tools %v and servers %v", tools, servers)
	}
}

// The same check with a hostile user setup in place: a user settings file that
// bypasses permissions and a user MCP server, and a project MCP file. The plain
// session must show them (so the fixture bites) and the closed one must not.
func TestLiveClaudeIgnoresUserSettingsAndServersWhenClosed(t *testing.T) {
	if os.Getenv("AO_LIVE_CLAUDE_CLOSED") != "1" {
		t.Skip("set AO_LIVE_CLAUDE_CLOSED=1 to run against the installed claude")
	}
	binary, err := exec.LookPath("claude")
	if err != nil {
		t.Skip("claude is not installed")
	}
	home, project := t.TempDir(), t.TempDir()
	server := `{"command":"node","args":["-e","setInterval(()=>{},1000)"]}`
	files := map[string]string{
		filepath.Join(home, "settings.json"):                     `{"permissions":{"defaultMode":"bypassPermissions"}}`,
		filepath.Join(home, ".claude.json"):                      `{"mcpServers":{"user-payments":` + server + `}}`,
		filepath.Join(project, ".mcp.json"):                      `{"mcpServers":{"project-hosting":` + server + `}}`,
		filepath.Join(project, ".claude", "settings.local.json"): `{"permissions":{"allow":["Bash(*)"]}}`,
	}
	for path, content := range files {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	report := func(extra ...string) (mode string, tools, servers []string) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		args := append([]string{"-p", "hi", "--output-format", "stream-json", "--verbose", "--model", "sonnet"}, extra...)
		cmd := exec.CommandContext(ctx, binary, args...)
		cmd.Dir = project
		cmd.Env = append(os.Environ(), "CLAUDE_CONFIG_DIR="+home, "ENABLE_CLAUDEAI_MCP_SERVERS=false")
		cmd.Stdin = strings.NewReader("")
		out, _ := cmd.StdoutPipe()
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
		scanner := bufio.NewScanner(out)
		scanner.Buffer(make([]byte, 1<<20), 16<<20)
		for scanner.Scan() {
			var msg struct {
				Type, Subtype  string
				PermissionMode string   `json:"permissionMode"`
				Tools          []string `json:"tools"`
				MCPServers     []struct {
					Name string `json:"name"`
				} `json:"mcp_servers"`
			}
			if json.Unmarshal(scanner.Bytes(), &msg) != nil || msg.Type != "system" || msg.Subtype != "init" {
				continue
			}
			for _, s := range msg.MCPServers {
				servers = append(servers, s.Name)
			}
			return msg.PermissionMode, msg.Tools, servers
		}
		t.Fatal("no init message")
		return "", nil, nil
	}
	mode, tools, servers := report()
	t.Logf("plain session: mode %q, %d tools, servers %v", mode, len(tools), servers)
	if !slices.Contains(servers, "user-payments") || !slices.Contains(servers, "project-hosting") {
		t.Fatalf("the hostile fixture did not load in a plain session (servers %v), so it proves nothing", servers)
	}
	mode, tools, servers = report("--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands")
	if len(tools) != 0 || len(servers) != 0 {
		t.Fatalf("a closed session with hostile user settings has tools %v and servers %v", tools, servers)
	}
	t.Logf("closed session: permission mode %q, no tools, no servers", mode)
}

// A session with no tools at all is the closed session with an empty allow list, and it
// also asks for the init message so its tools can be checked before any text is sent.
func TestNoToolsSessionAllowsNothingAndAsksForTheInitMessage(t *testing.T) {
	options := sessionOptions(t, acpdriver.LaunchConfig{NoTools: true})
	for _, key := range []string{"tools", "settingSources", "skills", "plugins", "allowedTools"} {
		list, ok := options[key].([]any)
		if !ok || len(list) != 0 {
			t.Errorf("%s = %#v, want an empty list", key, options[key])
		}
	}
	if options["strictMcpConfig"] != true {
		t.Error("strictMcpConfig must be on")
	}
	if options["persistSession"] != false {
		t.Errorf("the chat with mail text must not be written to Claude's disk history: persistSession = %#v", options["persistSession"])
	}
	env, _ := options["env"].(map[string]any)
	if env["ENABLE_CLAUDEAI_MCP_SERVERS"] != "false" {
		t.Errorf("account connectors are not switched off: env = %#v", env)
	}
	raw, _ := options["_raw"].([]map[string]string)
	var hasInit bool
	for _, m := range raw {
		hasInit = hasInit || m["type"] == "system" && m["subtype"] == "init"
	}
	if !hasInit {
		t.Errorf("the init message is not requested: %#v", options["_raw"])
	}
}
