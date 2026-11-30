package cli

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHooks_RefusesOnlyWorkerDevServers(t *testing.T) {
	const devServer = `{"tool_name":"Bash","tool_input":{"command":"npm run dev"}}`
	const previewStart = `{"tool_name":"Bash","tool_input":{"command":"ao preview start web"}}`
	cases := []struct {
		name    string
		agent   string
		kind    string
		config  string
		payload string
		shell   bool
		denied  bool
	}{
		{name: "worker", agent: "claude-code", kind: "worker", config: `{}`, payload: devServer, denied: true},
		{name: "worker without config", agent: "claude-code", kind: "worker", config: `null`, payload: devServer, denied: true},
		{name: "worker powershell", agent: "claude-code", kind: "worker", config: `{}`, denied: true,
			payload: `{"tool_name":"PowerShell","tool_input":{"command":"Start-Process npm -ArgumentList 'run','dev'"}}`},
		{name: "worker preview start", agent: "claude-code", kind: "worker", config: `{}`, payload: previewStart, denied: true},
		{name: "orchestrator preview start", agent: "claude-code", kind: "orchestrator", config: `{}`, payload: previewStart},
		{name: "preview start allowed by project", agent: "claude-code", kind: "worker", config: `{"workersMayStartServers":true}`, payload: previewStart},
		{name: "static preview", agent: "claude-code", kind: "worker", config: `{}`,
			payload: `{"tool_name":"Bash","tool_input":{"command":"ao preview README.md"}}`},
		{name: "orchestrator", agent: "claude-code", kind: "orchestrator", config: `{}`, payload: devServer},
		{name: "project allows it", agent: "claude-code", kind: "worker", config: `{"workersMayStartServers":true}`, payload: devServer},
		{name: "one-shot command", agent: "claude-code", kind: "worker", config: `{}`,
			payload: `{"tool_name":"Bash","tool_input":{"command":"npm test"}}`},
		{name: "other tool", agent: "claude-code", kind: "worker", config: `{}`,
			payload: `{"tool_name":"Write","tool_input":{"command":"npm run dev"}}`},
		{name: "other harness", agent: "codex", kind: "worker", config: `{}`, payload: devServer},
		{name: "person's shell tab", agent: "claude-code", kind: "worker", config: `{}`, payload: devServer, shell: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", "ao-7")
			t.Setenv("AO_REVIEW_SESSION_ID", "")
			t.Setenv("AO_SHELL_TERMINAL", "")
			if tc.shell {
				t.Setenv("AO_SHELL_TERMINAL", "1")
			}
			cfg := setConfigEnv(t)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/api/v1/sessions/ao-7":
					_, _ = io.WriteString(w, `{"session":{"id":"ao-7","projectId":"web","kind":"`+tc.kind+`"}}`)
				case "/api/v1/projects/web":
					_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"web","config":`+tc.config+`}}`)
				default:
					_, _ = io.WriteString(w, `{"ok":true}`)
				}
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			out, errOut, err := executeCLI(t, Deps{
				In:           strings.NewReader(tc.payload),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", tc.agent, "pre-tool-use")
			if err != nil {
				t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
			}
			denied := strings.Contains(out, `"permissionDecision":"deny"`)
			if denied != tc.denied {
				t.Fatalf("denied = %v, want %v; out=%s", denied, tc.denied, out)
			}
			if denied && !strings.Contains(out, "Run this via the orchestrator: ao staging") {
				t.Fatalf("refusal does not point at staging: %s", out)
			}
		})
	}
}
