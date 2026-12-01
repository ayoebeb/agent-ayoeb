package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAddsWorktreeOutsideTemp(t *testing.T) {
	windows := newShellPaths(true, map[string]string{
		"temp": `C:\Users\a\AppData\Local\Temp`, "tmp": `C:\Users\a\AppData\Local\Temp`,
		"home": `C:\Users\a`, "userprofile": `C:\Users\a`, "localappdata": `C:\Users\a\AppData\Local`,
	}, `C:\Users\a\AppData\Local\Temp`, "/tmp")
	windowsPS := newShellPaths(false, windows.vars, `C:\Users\a\AppData\Local\Temp`)
	posix := newShellPaths(true, map[string]string{"tmpdir": "/tmp", "home": "/home/a"}, "/tmp")
	const winCWD = `C:\Users\a\.ao\data\worktrees\p\p-1`
	const posixCWD = "/home/a/.ao/data/worktrees/p/p-1"

	cases := []struct {
		name       string
		paths      shellPaths
		cwd        string
		command    string
		powershell bool
		refused    bool
	}{
		{name: "sibling path", paths: posix, cwd: posixCWD, command: "git worktree add ../p-1-fix", refused: true},
		{name: "sibling with branch", paths: posix, cwd: posixCWD, command: "git worktree add -b ao/x ../p-1-mail origin/main", refused: true},
		{name: "bundled branch flag", paths: posix, cwd: posixCWD, command: "git worktree add -fb ao/x ../p-1-mail", refused: true},
		{name: "inside own worktree", paths: posix, cwd: posixCWD, command: "git worktree add lab main", refused: true},
		{name: "git -C", paths: posix, cwd: posixCWD, command: "git -C /home/a/repo worktree add ../x", refused: true},
		{name: "git -C unknown variable", paths: posix, cwd: posixCWD, command: "git -C $main worktree add ../x", refused: true},
		{name: "git -c config", paths: posix, cwd: posixCWD, command: "git -c core.longpaths=true worktree add ../x", refused: true},
		{name: "chained after cd", paths: posix, cwd: posixCWD, command: "cd /home/a/repo && git fetch && git worktree add ../x", refused: true},
		{name: "rtk wrapper", paths: posix, cwd: posixCWD, command: "rtk git worktree add ../x", refused: true},
		{name: "nested shell", paths: posix, cwd: posixCWD, command: `bash -c "git worktree add ../x"`, refused: true},
		{name: "in a loop", paths: posix, cwd: posixCWD, command: "for n in a b; do git worktree add ../$n; done", refused: true},
		{name: "temp escaped with dots", paths: posix, cwd: posixCWD, command: "git worktree add /tmp/../home/a/x", refused: true},
		{name: "unresolved target", paths: posix, cwd: posixCWD, command: `git worktree add "$lab" main`, refused: true},
		{name: "temp itself", paths: posix, cwd: posixCWD, command: "git worktree add /tmp main", refused: true},
		{name: "lookalike of temp", paths: posix, cwd: posixCWD, command: "git worktree add /tmpfoo/lab main", refused: true},

		{name: "lab in temp", paths: posix, cwd: posixCWD, command: "git worktree add /tmp/ao-lab main"},
		{name: "lab via TMPDIR", paths: posix, cwd: posixCWD, command: `git worktree add "${TMPDIR}/ao-lab" main`},
		{name: "lab relative from temp", paths: posix, cwd: posixCWD, command: "cd /tmp && git worktree add ao-lab main"},
		{name: "lab via -C temp", paths: posix, cwd: posixCWD, command: "git -C /tmp/clone worktree add ../ao-lab"},
		{name: "lab from another repo", paths: posix, cwd: posixCWD, command: "git -C $main worktree add --detach /tmp/ao-lab abc123"},
		{name: "list", paths: posix, cwd: posixCWD, command: "git worktree list"},
		{name: "remove", paths: posix, cwd: posixCWD, command: "git worktree remove ../x"},
		{name: "help", paths: posix, cwd: posixCWD, command: "git worktree add --help"},
		{name: "only mentioned", paths: posix, cwd: posixCWD, command: `git commit -m "never git worktree add ../x"`},
		{name: "in a heredoc", paths: posix, cwd: posixCWD, command: "cat <<'EOF'\ngit worktree add ../x\nEOF"},
		{name: "gh pr checkout", paths: posix, cwd: posixCWD, command: "gh pr checkout 12"},

		{name: "windows sibling", paths: windows, cwd: winCWD, command: `git worktree add ..\p-1-fix`, refused: true},
		{name: "windows absolute", paths: windows, cwd: winCWD, command: `git worktree add "C:\Users\a\code\lab" main`, refused: true},
		{name: "windows git exe", paths: windowsPS, cwd: winCWD, powershell: true, refused: true,
			command: `& "C:\Program Files\Git\cmd\git.exe" -C C:\Users\a\repo worktree add ..\lab`},
		{name: "powershell assignment", paths: windowsPS, cwd: winCWD, powershell: true, refused: true,
			command: `$out = git worktree add ..\lab`},
		{name: "powershell /tmp is not temp", paths: windowsPS, cwd: winCWD, powershell: true, refused: true,
			command: "git worktree add /tmp/lab"},
		{name: "windows temp", paths: windows, cwd: winCWD, command: `git worktree add 'C:\Users\a\AppData\Local\Temp\ao-lab' main`},
		{name: "windows temp unquoted", paths: windows, cwd: winCWD, command: `git worktree add C:\Users\a\AppData\Local\Temp\ao-lab main`},
		{name: "git bash drive path", paths: windows, cwd: winCWD, command: "git worktree add /c/Users/a/AppData/Local/Temp/ao-lab"},
		{name: "git bash /tmp", paths: windows, cwd: winCWD, command: "git worktree add /tmp/ao-lab main"},
		{name: "home appdata temp", paths: windows, cwd: winCWD, command: "git worktree add ~/AppData/Local/Temp/ao-lab"},
		{name: "powershell env temp", paths: windowsPS, cwd: winCWD, powershell: true,
			command: `git worktree add "$env:TEMP\ao-lab" main`},
		{name: "powershell localappdata", paths: windowsPS, cwd: winCWD, powershell: true,
			command: `Set-Location $env:LOCALAPPDATA\Temp; git worktree add ao-lab main`},
		{name: "cmd variable", paths: windowsPS, cwd: winCWD, powershell: true, command: `cmd /c "git worktree add %TEMP%\ao-lab"`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := addsWorktreeOutsideTemp(tc.paths.resolve("", tc.cwd), tc.command, tc.powershell, tc.paths, 0)
			if got != tc.refused {
				t.Fatalf("refused = %v, want %v for %q", got, tc.refused, tc.command)
			}
		})
	}
}

func TestHooks_RefusesOnlyWorkerWorktreesOutsideTemp(t *testing.T) {
	lab := filepath.Join(os.TempDir(), "ao-lab")
	cases := []struct {
		name    string
		agent   string
		kind    string
		command string
		shell   bool
		denied  bool
	}{
		{name: "worker sibling", agent: "claude-code", kind: "worker", command: "git worktree add ../x", denied: true},
		// The refusal wins over the dev server one, so only one decision is written.
		{name: "worker sibling then server", agent: "claude-code", kind: "worker", command: "git worktree add ../x && npm run dev", denied: true},
		{name: "worker lab", agent: "claude-code", kind: "worker", command: `git worktree add "` + lab + `" main`},
		{name: "orchestrator", agent: "claude-code", kind: "orchestrator", command: "git worktree add ../x"},
		{name: "other harness", agent: "codex", kind: "worker", command: "git worktree add ../x"},
		{name: "person's shell tab", agent: "claude-code", kind: "worker", command: "git worktree add ../x", shell: true},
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
					_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"web","config":{}}}`)
				default:
					_, _ = io.WriteString(w, `{"ok":true}`)
				}
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			payload, err := json.Marshal(map[string]any{
				"tool_name":  "Bash",
				"cwd":        "/home/a/.ao/data/worktrees/web/ao-7",
				"tool_input": map[string]string{"command": tc.command},
			})
			if err != nil {
				t.Fatal(err)
			}
			out, errOut, err := executeCLI(t, Deps{
				In:           strings.NewReader(string(payload)),
				ProcessAlive: func(int) bool { return true },
			}, "hooks", tc.agent, "pre-tool-use")
			if err != nil {
				t.Fatalf("unexpected error: %v\nstderr=%s", err, errOut)
			}
			if got := strings.Count(out, `"permissionDecision":"deny"`); got != map[bool]int{true: 1}[tc.denied] {
				t.Fatalf("denials = %d, denied want %v; out=%s", got, tc.denied, out)
			}
			if tc.denied && !strings.Contains(out, "system temp folder") {
				t.Fatalf("refusal does not name the exception: %s", out)
			}
		})
	}
}
