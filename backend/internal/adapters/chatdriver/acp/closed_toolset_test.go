package acp

import (
	"context"
	"io"
	"log/slog"
	"reflect"
	"sync"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func closedConversation(closed bool) *conversation {
	return &conversation{
		log:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessionID:     "claude-session",
		events:        make(chan ports.ChatEvent, 8),
		closedToolset: closed,
		aoSessionID:   "ao-assistant",
	}
}

// What a closed session reports about its tools goes to the reporter, with the
// AO session id, so the daemon can compare it with the allowlist.
func TestClosedSessionReportsItsToolsAndServers(t *testing.T) {
	var mu sync.Mutex
	var got struct {
		id      domain.SessionID
		tools   []string
		servers []string
		calls   int
	}
	SetToolsetReporter(func(id domain.SessionID, tools, servers []string) {
		mu.Lock()
		defer mu.Unlock()
		got.id, got.tools, got.servers, got.calls = id, tools, servers, got.calls+1
	})
	t.Cleanup(func() { SetToolsetReporter(nil) })
	init := `{"sessionId":"claude-session","message":{"type":"system","subtype":"init","tools":["Bash","mcp__ao__assistant_context"],"mcp_servers":[{"name":"ao","status":"connected"},{"name":"mail","status":"connected"}]}}`

	open := closedConversation(false)
	open.handleNotification(claudeSDKMessageMethod, []byte(init))
	if got.calls != 0 {
		t.Fatal("an ordinary session has no allowlist to report against")
	}
	closed := closedConversation(true)
	closed.handleNotification(claudeSDKMessageMethod, []byte(init))
	mu.Lock()
	defer mu.Unlock()
	if got.calls != 1 || got.id != "ao-assistant" ||
		!reflect.DeepEqual(got.tools, []string{"Bash", "mcp__ao__assistant_context"}) ||
		!reflect.DeepEqual(got.servers, []string{"ao", "mail"}) {
		t.Fatalf("report = %+v", got)
	}
}

// A permission request in a closed session is for a tool outside the list: the
// tools inside it are allowed up front. It is refused, and never reaches the owner.
func TestClosedSessionRefusesEveryPermissionRequest(t *testing.T) {
	request := acpsdk.RequestPermissionRequest{
		ToolCall: acpsdk.ToolCallUpdate{ToolCallId: "bash-1"},
		Options: []acpsdk.PermissionOption{
			{OptionId: "allow-always", Name: "Always", Kind: acpsdk.PermissionOptionKindAllowAlways},
			{OptionId: "allow", Name: "Allow", Kind: acpsdk.PermissionOptionKindAllowOnce},
			{OptionId: "deny", Name: "Deny", Kind: acpsdk.PermissionOptionKindRejectOnce},
		},
	}
	conv := closedConversation(true)
	// Even a bypass mode, and an automatic policy that would allow it, change nothing.
	conv.permissionMode = ports.PermissionModeBypassPermissions
	conv.permissionFor = func(ports.PermissionMode, acpsdk.RequestPermissionRequest) (acpsdk.PermissionOptionId, bool) {
		return "allow", true
	}
	response, err := conv.RequestPermission(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	if response.Outcome.Selected == nil || response.Outcome.Selected.OptionId != "deny" {
		t.Fatalf("the request was not refused: %#v", response)
	}
	select {
	case event := <-conv.events:
		t.Fatalf("a refused request must not be parked for the owner: %#v", event)
	default:
	}
	request.Options = request.Options[:2]
	response, err = conv.RequestPermission(context.Background(), request)
	if err != nil || response.Outcome.Cancelled == nil {
		t.Fatalf("with nothing to reject with, the request is cancelled: %#v %v", response, err)
	}
}

// A binding that cannot keep the toolset closed must not start such a session.
func TestABindingWithoutTheGuaranteeRefusesAClosedSession(t *testing.T) {
	d := &Driver{cfg: Config{Harness: domain.HarnessCodex}}
	if err := d.requireClosedToolset(LaunchConfig{ClosedToolset: true}); err == nil {
		t.Fatal("started a closed session on a binding that cannot close it")
	}
	if err := d.requireClosedToolset(LaunchConfig{}); err != nil {
		t.Fatalf("an ordinary session: %v", err)
	}
	d.cfg.GuaranteesClosedToolset = true
	if err := d.requireClosedToolset(LaunchConfig{ClosedToolset: true}); err != nil {
		t.Fatalf("a binding with the guarantee: %v", err)
	}
}

func TestClosedToolsetComesFromTheToolServerConfig(t *testing.T) {
	if ClosedToolset(nil) || ClosedToolset([]ports.ChatMCPServerConfig{{Name: "ao"}}) {
		t.Fatal("no closed server, no closed toolset")
	}
	if !ClosedToolset([]ports.ChatMCPServerConfig{{Name: "x"}, {Name: "ao", ClosedToolset: true}}) {
		t.Fatal("a closed server closes the session")
	}
}

// A session with no tools at all reports to its own check and never to the assistant's
// reporter: a session is one kind or the other.
func TestNoToolsSessionReportsToItsOwnCheckOnly(t *testing.T) {
	assistantCalls := 0
	SetToolsetReporter(func(domain.SessionID, []string, []string) { assistantCalls++ })
	t.Cleanup(func() { SetToolsetReporter(nil) })
	var tools, servers []string
	calls := 0
	conv := closedConversation(true)
	conv.noTools = true
	conv.onToolset = func(t, s []string) { tools, servers, calls = t, s, calls+1 }
	conv.handleNotification(claudeSDKMessageMethod, []byte(`{"sessionId":"claude-session","message":{"type":"system","subtype":"init","tools":["Bash"],"mcp_servers":[{"name":"x"}]}}`))
	if assistantCalls != 0 {
		t.Fatal("the assistant's reporter must not hear about a no-tools session")
	}
	if calls != 1 || !reflect.DeepEqual(tools, []string{"Bash"}) || !reflect.DeepEqual(servers, []string{"x"}) {
		t.Fatalf("report = %d %v %v", calls, tools, servers)
	}
}
