package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestWritesClaudeMemory(t *testing.T) {
	const account = "C:\\Users\\u\\.ao\\data\\agent-accounts\\claude\\0b59\\projects\\C--repo\\memory"
	file := func(tool, path string) map[string]any {
		return map[string]any{"tool_name": tool, "cwd": "/repo", "tool_input": map[string]any{"file_path": path}}
	}
	shell := func(tool, command string) map[string]any {
		return map[string]any{"tool_name": tool, "cwd": "/repo", "tool_input": map[string]any{"command": command}}
	}
	cases := []struct {
		name    string
		payload map[string]any
		want    bool
	}{
		{"edit account memory", file("Edit", account+"\\note.md"), true},
		{"write home memory", file("Write", "/home/u/.claude/projects/-repo/memory/a.md"), true},
		{"multiedit index", file("MultiEdit", "/home/u/.claude/projects/-repo/memory/MEMORY.md"), true},
		{"memory.md beside the project", file("Write", "/home/u/.claude/projects/-repo/MEMORY.md"), true},
		{"relative climb", file("Write", "../home/u/.claude/projects/-repo/memory/a.md"), true},
		{"worktree file", file("Edit", "/repo/backend/memory/store.go"), false},
		{"worktree MEMORY.md", file("Write", "/repo/MEMORY.md"), false},
		{"a projects/memory folder in the repo", file("Write", "/repo/projects/x/memory/a.go"), false},
		{"claude transcript", file("Write", "/home/u/.claude/projects/-repo/session.jsonl"), false},
		{"claude settings", file("Edit", "/repo/.claude/settings.json"), false},
		{"reading is fine", file("Read", account+"\\note.md"), false},
		{"redirect", shell("Bash", "echo hi >> ~/.claude/projects/-repo/memory/MEMORY.md"), true},
		{"quoted redirect with heredoc", shell("Bash", "cat > \""+account+"\\n.md\" <<'EOF'\nbody\nEOF"), true},
		{"redirect after heredoc", shell("Bash", "cat <<EOF\ntext\nEOF\necho x >~/.claude/projects/p/memory/a.md"), true},
		{"tee", shell("Bash", "echo hi | tee -a ~/.claude/projects/p/memory/a.md"), true},
		{"after cd", shell("Bash", "cd ~/.claude/projects/p/memory && echo hi > a.md"), true},
		{"powershell set-content", shell("PowerShell", "Set-Content -Path \"$HOME\\.claude\\projects\\p\\memory\\a.md\" -Value hi"), true},
		{"powershell redirect", shell("PowerShell", "'hi' > "+account+"\\a.md"), true},
		{"reading memory into the repo", shell("Bash", "cat ~/.claude/projects/p/memory/a.md > notes.txt"), false},
		{"text that mentions a redirect", shell("Bash", "ao report --done --note 'do not run echo > ~/.claude/projects/p/memory/a.md'"), false},
		{"heredoc body", shell("Bash", "cat > notes.txt <<EOF\necho > ~/.claude/projects/p/memory/a.md\nEOF"), false},
		{"ordinary redirect", shell("Bash", "go test ./... > out.log 2>&1"), false},
		{"powershell value is not a target", shell("PowerShell", "Set-Content -Path notes.txt -Value '~/.claude/projects/p/memory/a.md'"), false},
		{"powershell positional value", shell("PowerShell", "Set-Content notes.txt '~/.claude/projects/p/memory/a.md'"), false},
		{"powershell value before path", shell("PowerShell", "Add-Content -Value '~/.claude/projects/p/memory/a.md' -Path notes.txt"), false},
		{"piped path text to a worktree file", shell("PowerShell", "'~/.claude/projects/p/memory/a.md' | Out-File -FilePath notes.txt -Encoding utf8"), false},
		{"powershell positional target", shell("PowerShell", "Set-Content -Value hi ~/.claude/projects/p/memory/a.md"), true},
		{"powershell target after a switch", shell("PowerShell", "'hi' | Out-File -Append ~/.claude/projects/p/memory/a.md"), true},
		{"powershell bound path", shell("PowerShell", "Set-Content -LiteralPath:"+account+"\\a.md hi"), true},
		{"powershell tee", shell("PowerShell", "'hi' | tee -FilePath ~/.claude/projects/p/memory/a.md"), true},
		{"tee with a redirect", shell("Bash", "echo hi | tee notes.txt > ~/.claude/projects/p/memory/a.md"), true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			payload, err := json.Marshal(tc.payload)
			if err != nil {
				t.Fatal(err)
			}
			if got := writesClaudeMemory(payload); got != tc.want {
				t.Fatalf("writesClaudeMemory = %v, want %v for %s", got, tc.want, payload)
			}
		})
	}
}

func TestHooks_RefusesOnlyWorkerMemoryWrites(t *testing.T) {
	const memory = `{"tool_name":"Edit","tool_input":{"file_path":"/home/u/.claude/projects/p/memory/a.md"}}`
	cases := []struct {
		name    string
		agent   string
		kind    string
		payload string
		shell   bool
		denied  bool
	}{
		{name: "worker", agent: "claude-code", kind: "worker", payload: memory, denied: true},
		{name: "orchestrator", agent: "claude-code", kind: "orchestrator", payload: memory},
		{name: "worker other path", agent: "claude-code", kind: "worker", payload: `{"tool_name":"Edit","tool_input":{"file_path":"/repo/a.go"}}`},
		{name: "other harness", agent: "codex", kind: "worker", payload: memory},
		{name: "person's shell tab", agent: "claude-code", kind: "worker", payload: memory, shell: true},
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
				if r.URL.Path == "/api/v1/sessions/ao-7" {
					_, _ = io.WriteString(w, `{"session":{"id":"ao-7","projectId":"web","kind":"`+tc.kind+`"}}`)
					return
				}
				_, _ = io.WriteString(w, `{"ok":true}`)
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
			if denied := strings.Contains(out, `"permissionDecision":"deny"`); denied != tc.denied {
				t.Fatalf("denied = %v, want %v; out=%s", denied, tc.denied, out)
			}
			if tc.denied && !strings.Contains(out, "ao report --note") {
				t.Fatalf("refusal does not point at ao report: %s", out)
			}
		})
	}
}
