package cli

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	assistantsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/assistant"
)

func toolNames(r mcpReply) []string {
	var names []string
	for _, tool := range r.Result.Tools {
		names = append(names, tool.Name)
	}
	return names
}

// The assistant's `ao mcp` lists its own tools and none of the others: no
// html_preview, no html_render, no computer use, whatever else is enabled.
func TestAssistantMCPOffersOnlyTheAssistantsTools(t *testing.T) {
	t.Setenv("AO_ASSISTANT", "1")
	t.Setenv("AO_COMPUTER_USE", "1")
	got := toolNames(runMCP(t, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)[0])
	if !slices.Equal(got, assistantsvc.ToolNames()) {
		t.Fatalf("tools = %v, want exactly %v (the list the harness allows)", got, assistantsvc.ToolNames())
	}
	if !slices.Equal(got, assistantToolNames) {
		t.Fatalf("the server's own list %v differs from the daemon's %v", assistantToolNames, got)
	}
}

func TestAssistantMCPRefusesEveryOtherTool(t *testing.T) {
	t.Setenv("AO_ASSISTANT", "1")
	t.Setenv("AO_SESSION_ID", "chat-1")
	for _, name := range []string{"html_render", "html_preview", "click", "Bash", "assistant_send"} {
		reply := runMCP(t, mcpCall(name, map[string]any{"html": "<p>x</p>", "title": "t"}))[0]
		if reply.Error == nil || reply.Result.IsError {
			t.Errorf("%s: want a protocol error for an unknown tool, got %+v", name, reply)
		}
	}
}

func TestOrdinaryMCPDoesNotOfferTheAssistantsTools(t *testing.T) {
	t.Setenv("AO_ASSISTANT", "")
	got := toolNames(runMCP(t, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)[0])
	for _, name := range assistantToolNames {
		if slices.Contains(got, name) {
			t.Errorf("an ordinary chat can see %s", name)
		}
	}
	reply := runMCP(t, mcpCall("assistant_context", map[string]any{}))[0]
	if reply.Error == nil {
		t.Errorf("an ordinary chat can call assistant_context: %+v", reply)
	}
}

func TestAssistantToolsCallTheDaemonAsTheirOwnSession(t *testing.T) {
	t.Setenv("AO_ASSISTANT", "1")
	t.Setenv("AO_SESSION_ID", "chat-1")
	cfg := setConfigEnv(t)
	var mu sync.Mutex
	var hits []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits = append(hits, r.Method+" "+r.URL.RequestURI())
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/assistant-sessions/chat-1/read":
			_, _ = w.Write([]byte(`{"text":"inhoud"}`))
		default:
			_, _ = w.Write([]byte(`{"removed":true,"id":"n1"}`))
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	replies := runMCP(t,
		mcpCall("assistant_read", map[string]any{"path": "a b.txt"}),
		mcpCall("assistant_card_rm", map[string]any{"id": "x"}),
		mcpCall("assistant_card_set", map[string]any{"id": "x", "title": "t", "handoff_project": "shop"}),
		mcpCall("assistant_remember", map[string]any{"text": "iets"}),
	)
	if replies[0].Result.IsError || len(replies[0].Result.Content) == 0 || replies[0].Result.Content[0].Text != "inhoud" {
		t.Errorf("read = %+v", replies[0])
	}
	if !replies[2].Result.IsError {
		t.Errorf("a handoff needs both the project and the task: %+v", replies[2])
	}
	mu.Lock()
	defer mu.Unlock()
	want := []string{"GET /api/v1/assistant-sessions/chat-1/read?path=a+b.txt", "DELETE /api/v1/assistant-sessions/chat-1/cards/x", "POST /api/v1/assistant-sessions/chat-1/notes"}
	if !slices.Equal(hits, want) {
		t.Errorf("requests = %v, want %v", hits, want)
	}
}

func TestAssistantToolsNeedTheirOwnSession(t *testing.T) {
	t.Setenv("AO_ASSISTANT", "1")
	t.Setenv("AO_SESSION_ID", "")
	reply := runMCP(t, mcpCall("assistant_context", map[string]any{}))[0]
	if !reply.Result.IsError {
		t.Fatalf("without a session the tool must fail: %+v", reply)
	}
}

func TestAssistantReadShowsAPhotoAsAnImageAndNotAsText(t *testing.T) {
	t.Setenv("AO_ASSISTANT", "1")
	t.Setenv("AO_SESSION_ID", "chat-1")
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"text":"Photo: bon.png","mimeType":"image/png","data":"aGVsbG8="}`))
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	reply := runMCP(t, mcpCall("assistant_read", map[string]any{"path": ".ao-attachments/bon.png"}))[0]
	var image bool
	for _, c := range reply.Result.Content {
		if c.Type == "image" && c.MimeType == "image/png" && c.Data == "aGVsbG8=" {
			image = true
		}
	}
	if reply.Result.IsError || !image {
		t.Fatalf("a photo must come back as an image block: %+v", reply.Result)
	}
}

func TestAssistantContextLabelsTheIdAndTheName(t *testing.T) {
	var out assistantContextResponse
	out.Projects = append(out.Projects, struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}{ID: "repo", Name: "Proefwinkel"})
	text := formatAssistantContext(out)
	if !strings.Contains(text, "- id: repo | name: Proefwinkel") || strings.Contains(text, "Proefwinkel (repo)") {
		t.Fatalf("id and name must be labelled, not a bare pair: %q", text)
	}
}
