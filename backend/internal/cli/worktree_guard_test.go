package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func testShellHosts() (windows, posix shellHost) {
	windows = shellHost{windows: true, foldCase: true, temp: `C:\Users\a\AppData\Local\Temp`, env: map[string]string{
		"TEMP": `C:\Users\a\AppData\Local\Temp`, "TMP": `C:\Users\a\AppData\Local\Temp`,
		"HOME": `C:\Users\a`, "USERPROFILE": `C:\Users\a`, "LOCALAPPDATA": `C:\Users\a\AppData\Local`,
	}}
	posix = shellHost{temp: "/tmp", env: map[string]string{"TMPDIR": "/tmp", "HOME": "/home/a"}}
	return windows, posix
}

func TestAddsWorktreeOutsideTemp(t *testing.T) {
	windows, posix := testShellHosts()
	const winCWD = `C:\Users\a\.ao\data\worktrees\p\p-1`
	const posixCWD = "/home/a/.ao/data/worktrees/p/p-1"

	cases := []struct {
		name       string
		host       shellHost
		cwd        string
		command    string
		powershell bool
		refused    bool
	}{
		{name: "sibling path", host: posix, cwd: posixCWD, command: "git worktree add ../p-1-fix", refused: true},
		{name: "sibling with branch", host: posix, cwd: posixCWD, command: "git worktree add -b ao/x ../p-1-mail origin/main", refused: true},
		{name: "bundled branch flag", host: posix, cwd: posixCWD, command: "git worktree add -fb ao/x ../p-1-mail", refused: true},
		{name: "inside own worktree", host: posix, cwd: posixCWD, command: "git worktree add lab main", refused: true},
		{name: "git -C", host: posix, cwd: posixCWD, command: "git -C /home/a/repo worktree add ../x", refused: true},
		{name: "git -C unknown variable", host: posix, cwd: posixCWD, command: "git -C $main worktree add ../x", refused: true},
		{name: "git -c config", host: posix, cwd: posixCWD, command: "git -c core.longpaths=true worktree add ../x", refused: true},
		{name: "chained after cd", host: posix, cwd: posixCWD, command: "cd /home/a/repo && git fetch && git worktree add ../x", refused: true},
		{name: "rtk wrapper", host: posix, cwd: posixCWD, command: "rtk git worktree add ../x", refused: true},
		{name: "nested shell", host: posix, cwd: posixCWD, command: `bash -c "git worktree add ../x"`, refused: true},
		{name: "in a loop", host: posix, cwd: posixCWD, command: "for n in a b; do git worktree add ../$n; done", refused: true},
		{name: "temp escaped with dots", host: posix, cwd: posixCWD, command: "git worktree add /tmp/../home/a/x", refused: true},
		{name: "unresolved target", host: posix, cwd: posixCWD, command: `git worktree add "$lab" main`, refused: true},
		{name: "temp itself", host: posix, cwd: posixCWD, command: "git worktree add /tmp main", refused: true},
		{name: "lookalike of temp", host: posix, cwd: posixCWD, command: "git worktree add /tmpfoo/lab main", refused: true},

		{name: "lab in temp", host: posix, cwd: posixCWD, command: "git worktree add /tmp/ao-lab main"},
		{name: "lab via TMPDIR", host: posix, cwd: posixCWD, command: `git worktree add "${TMPDIR}/ao-lab" main`},
		{name: "lab relative from temp", host: posix, cwd: posixCWD, command: "cd /tmp && git worktree add ao-lab main"},
		{name: "lab via -C temp", host: posix, cwd: posixCWD, command: "git -C /tmp/clone worktree add ../ao-lab"},
		{name: "lab from another repo", host: posix, cwd: posixCWD, command: "git -C $main worktree add --detach /tmp/ao-lab abc123"},
		{name: "list", host: posix, cwd: posixCWD, command: "git worktree list"},
		{name: "remove", host: posix, cwd: posixCWD, command: "git worktree remove ../x"},
		{name: "help", host: posix, cwd: posixCWD, command: "git worktree add --help"},
		{name: "only mentioned", host: posix, cwd: posixCWD, command: `git commit -m "never git worktree add ../x"`},
		{name: "in a heredoc", host: posix, cwd: posixCWD, command: "cat <<'EOF'\ngit worktree add ../x\nEOF"},
		{name: "gh pr checkout", host: posix, cwd: posixCWD, command: "gh pr checkout 12"},
		{name: "cd with && over lines", host: posix, cwd: posixCWD, command: "cd /tmp &&\ngit status && git worktree add lab"},
		{name: "cd inside the subshell", host: posix, cwd: posixCWD, command: "(cd /tmp && git worktree add lab)"},
		{name: "absolute lab after ;", host: posix, cwd: posixCWD, command: "cd /home/a; git worktree add /tmp/lab"},

		{name: "cd left in a subshell", host: posix, cwd: posixCWD, command: "(cd /tmp); git worktree add lab", refused: true},
		{name: "cd left in a subshell with &&", host: posix, cwd: posixCWD, command: "(cd /tmp) && git worktree add lab", refused: true},
		{name: "cd then ;", host: posix, cwd: posixCWD, command: "cd /tmp/x; git worktree add lab", refused: true},
		{name: "cd that may fail", host: posix, cwd: posixCWD, command: "cd /tmp/x || git worktree add lab", refused: true},
		{name: "cd in a pipe", host: posix, cwd: posixCWD, command: "true | cd /tmp && git worktree add lab", refused: true},
		{name: "conditional cd", host: posix, cwd: posixCWD, command: "true || cd /tmp && git worktree add lab", refused: true},
		{name: "negated cd", host: posix, cwd: posixCWD, command: "! cd /tmp && git worktree add lab", refused: true},
		{name: "popd", host: posix, cwd: posixCWD, command: "pushd /tmp && popd && git worktree add lab", refused: true},
		{name: "case matters", host: posix, cwd: posixCWD, command: "git worktree add /TMP/lab", refused: true},
		{name: "bash variables are case-sensitive", host: posix, cwd: posixCWD, command: "git worktree add $tmpdir/lab", refused: true},

		// A variable the command changes no longer has the value the hook sees.
		{name: "assigned before use", host: posix, cwd: posixCWD, command: `TMPDIR=$PWD && git worktree add "$TMPDIR/lab"`, refused: true},
		{name: "exported before use", host: posix, cwd: posixCWD, command: "export TMPDIR=$PWD; git worktree add $TMPDIR/lab", refused: true},
		{name: "appended before use", host: posix, cwd: posixCWD, command: "TMPDIR+=/../x && git worktree add $TMPDIR/lab", refused: true},
		{name: "unset before use", host: posix, cwd: posixCWD, command: `unset TMPDIR && git worktree add "$TMPDIR/lab"`, refused: true},
		{name: "read into", host: posix, cwd: posixCWD, command: `read -r TMPDIR && git worktree add "${TMPDIR}/lab"`, refused: true},
		{name: "loop variable", host: posix, cwd: posixCWD, command: "for TMPDIR in .; do git worktree add $TMPDIR/lab; done", refused: true},
		{name: "default assignment", host: posix, cwd: posixCWD, command: ": ${TMPDIR:=/x} && git worktree add $TMPDIR/lab", refused: true},
		{name: "sourced script", host: posix, cwd: posixCWD, command: `source ./env.sh && git worktree add "$TMPDIR/lab"`, refused: true},
		{name: "assigned for a child shell", host: posix, cwd: posixCWD, command: "TMPDIR=$PWD bash -c 'git worktree add $TMPDIR/lab'", refused: true},
		{name: "reassigned HOME moves ~", host: windows, cwd: winCWD, command: "HOME=$PWD && git worktree add ~/AppData/Local/Temp/lab", refused: true},
		{name: "powershell assignment of env", host: windows, cwd: winCWD, powershell: true, refused: true,
			command: `$env:temp = $PWD; git worktree add $env:TEMP\lab`},
		{name: "powershell Set-Item env", host: windows, cwd: winCWD, powershell: true, refused: true,
			command: `Set-Item Env:\TEMP $PWD; git worktree add "$env:TEMP\lab"`},
		{name: "cmd set", host: windows, cwd: winCWD, powershell: true, refused: true,
			command: `cmd /c "set TEMP=%CD% && git worktree add %TEMP%\lab"`},
		{name: "only read before use", host: posix, cwd: posixCWD, command: `echo $TMPDIR && git worktree add "$TMPDIR/lab"`},
		{name: "literal path after an assignment", host: posix, cwd: posixCWD, command: "TMPDIR=$PWD && git worktree add /tmp/lab"},
		{name: "name inside a path is no change", host: windows, cwd: winCWD, powershell: true,
			command: `Write-Host $env:TEMP; git worktree add $env:TEMP\temp-lab`},

		// Quoting decides whether a variable or `~` expands at all.
		{name: "single-quoted variable is literal", host: posix, cwd: posixCWD, command: "git worktree add '$TMPDIR/ao-lab'", refused: true},
		{name: "single-quoted braces are literal", host: posix, cwd: posixCWD, command: "git worktree add '${TMPDIR}'/ao-lab", refused: true},
		{name: "escaped variable is literal", host: posix, cwd: posixCWD, command: `git worktree add \$TMPDIR/ao-lab`, refused: true},
		{name: "escaped in double quotes is literal", host: posix, cwd: posixCWD, command: `git worktree add "\$TMPDIR/ao-lab"`, refused: true},
		{name: "double-quoted variable expands", host: posix, cwd: posixCWD, command: `git worktree add "$TMPDIR/ao-lab"`},
		{name: "quoted variable then plain text expands", host: posix, cwd: posixCWD, command: `git worktree add "$TMPDIR"/ao-lab`},
		{name: "quoted tilde is literal", host: windows, cwd: winCWD, command: `git worktree add "~/AppData/Local/Temp/ao-lab"`, refused: true},
		{name: "single-quoted cd is literal", host: posix, cwd: posixCWD, command: "cd '$TMPDIR' && git worktree add lab", refused: true},
		{name: "single-quoted -C is literal", host: posix, cwd: posixCWD, command: "git -C '$TMPDIR' worktree add lab", refused: true},
		{name: "child shell expands what the parent quoted", host: posix, cwd: posixCWD, command: "bash -c 'git worktree add $TMPDIR/ao-lab'"},
		{name: "powershell single quotes are literal", host: windows, cwd: winCWD, powershell: true, refused: true,
			command: `git worktree add '$env:TEMP\ao-lab'`},
		{name: "powershell escaped variable is literal", host: windows, cwd: winCWD, powershell: true, refused: true,
			command: "git worktree add `$env:TEMP\\ao-lab"},
		{name: "powershell does not expand ~ for git", host: windows, cwd: winCWD, powershell: true, refused: true,
			command: `git worktree add ~/AppData/Local/Temp/ao-lab`},

		{name: "windows sibling", host: windows, cwd: winCWD, command: `git worktree add ..\p-1-fix`, refused: true},
		{name: "windows absolute", host: windows, cwd: winCWD, command: `git worktree add "C:\Users\a\code\lab" main`, refused: true},
		{name: "windows git exe", host: windows, cwd: winCWD, powershell: true, refused: true,
			command: `& "C:\Program Files\Git\cmd\git.exe" -C C:\Users\a\repo worktree add ..\lab`},
		{name: "powershell assignment", host: windows, cwd: winCWD, powershell: true, refused: true,
			command: `$out = git worktree add ..\lab`},
		{name: "powershell /tmp is not temp", host: windows, cwd: winCWD, powershell: true, refused: true,
			command: "git worktree add /tmp/lab"},
		{name: "windows temp", host: windows, cwd: winCWD, command: `git worktree add 'C:\Users\a\AppData\Local\Temp\ao-lab' main`},
		{name: "windows temp unquoted", host: windows, cwd: winCWD, command: `git worktree add C:\Users\a\AppData\Local\Temp\ao-lab main`},
		{name: "git bash drive path", host: windows, cwd: winCWD, command: "git worktree add /c/Users/a/AppData/Local/Temp/ao-lab"},
		{name: "git bash /tmp", host: windows, cwd: winCWD, command: "git worktree add /tmp/ao-lab main"},
		{name: "home appdata temp", host: windows, cwd: winCWD, command: "git worktree add ~/AppData/Local/Temp/ao-lab"},
		{name: "powershell env temp", host: windows, cwd: winCWD, powershell: true,
			command: `git worktree add "$env:TEMP\ao-lab" main`},
		{name: "powershell localappdata", host: windows, cwd: winCWD, powershell: true,
			command: `Set-Location $env:LOCALAPPDATA\Temp && git worktree add ao-lab main`},
		{name: "powershell cd then ;", host: windows, cwd: winCWD, powershell: true, refused: true,
			command: `Set-Location $env:TEMP; git worktree add ao-lab`},
		{name: "powershell has no percent variables", host: windows, cwd: winCWD, powershell: true, refused: true,
			command: `git worktree add %TEMP%\ao-lab`},
		{name: "bash lab from powershell", host: windows, cwd: winCWD, powershell: true,
			command: `bash -c 'git worktree add /tmp/ao-lab main'`},
		{name: "bash drive path from powershell", host: windows, cwd: winCWD, powershell: true,
			command: `bash -c 'git worktree add /c/Users/a/AppData/Local/Temp/ao-lab'`},
		{name: "bash sibling from powershell", host: windows, cwd: winCWD, powershell: true, refused: true,
			command: `bash -c 'git worktree add ../lab'`},
		{name: "powershell lab from bash", host: windows, cwd: winCWD,
			command: `pwsh -c 'git worktree add $env:TEMP\ao-lab'`},
		{name: "powershell /tmp from bash", host: windows, cwd: winCWD, refused: true,
			command: `pwsh -c 'git worktree add /tmp/ao-lab'`},
		{name: "powershell inherits a Git Bash temp dir", host: windows, cwd: winCWD,
			command: `cd /tmp && pwsh -c 'git worktree add ao-lab'`},
		{name: "cmd variable", host: windows, cwd: winCWD, powershell: true, command: `cmd /c "git worktree add %TEMP%\ao-lab"`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			kind := bashShell
			if tc.powershell {
				kind = powerShell
			}
			got := addsWorktreeOutsideTemp(tc.host, kind, tc.host.resolve(kind, "", tc.cwd), tc.command, 0)
			if got != tc.refused {
				t.Fatalf("refused = %v, want %v for %q", got, tc.refused, tc.command)
			}
		})
	}
}

// A link inside temp that leads elsewhere does not make a path temporary.
func TestAddsWorktreeOutsideTempFollowsLinks(t *testing.T) {
	temp, outside := t.TempDir(), t.TempDir()
	if err := os.Mkdir(filepath.Join(outside, "repo"), 0o750); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(temp, "project")
	if runtime.GOOS == "windows" {
		if out, err := exec.Command("cmd", "/c", "mklink", "/J", link, filepath.Join(outside, "repo")).CombinedOutput(); err != nil {
			t.Fatalf("mklink: %v: %s", err, out)
		}
	} else if err := os.Symlink(filepath.Join(outside, "repo"), link); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(link) })

	// Only this test's own folder counts as temp: outside lies under the real one.
	host := currentShellHost()
	host.temp, host.alsoTemp = temp, nil
	slash := filepath.ToSlash
	for _, tc := range []struct {
		command string
		refused bool
	}{
		{command: "git worktree add '" + slash(temp) + "/lab'"},
		{command: "git worktree add '" + slash(temp) + "/new/lab'"},
		{command: "git worktree add '" + slash(link) + "/lab'", refused: true},
		{command: "git worktree add '" + slash(link) + "/new/lab'", refused: true},
		{command: "git -C '" + slash(link) + "' worktree add ../lab", refused: true},
		{command: "cd '" + slash(link) + "' && git worktree add lab", refused: true},
	} {
		got := addsWorktreeOutsideTemp(host, bashShell, "", tc.command, 0)
		if got != tc.refused {
			t.Errorf("refused = %v, want %v for %q", got, tc.refused, tc.command)
		}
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
		// So does the memory refusal: Claude reads one decision.
		{name: "worker sibling and memory write", agent: "claude-code", kind: "worker", denied: true,
			command: "git worktree add ../x && echo note > ~/.claude/projects/p/memory/MEMORY.md"},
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
