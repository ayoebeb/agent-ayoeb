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

const (
	winTemp     = `C:\Users\a\AppData\Local\Temp`
	winSession  = `C:\Users\a\.ao\data\temp\p-1`
	posixTemp   = "/tmp"
	unixSession = "/home/a/.ao/data/temp/p-1"
)

func testTempFolders() (windows, posix tempFolders) {
	windows = tempFolders{windows: true, foldCase: true, shellTemp: winTemp, roots: []string{winTemp, winSession}}
	posix = tempFolders{shellTemp: posixTemp, roots: []string{posixTemp, unixSession}}
	return windows, posix
}

func TestWorktreeGuardRules(t *testing.T) {
	windows, posix := testTempFolders()
	type tc struct {
		temp       tempFolders
		powershell bool
		command    string
	}
	shortWin := tempFolders{windows: true, foldCase: true, shellTemp: `C:\Users\RUNNER~1\AppData\Local\Temp`,
		roots: []string{`C:\Users\RUNNER~1\AppData\Local\Temp`}}
	tildePosix := tempFolders{shellTemp: "/tmp/a~b", roots: []string{"/tmp/a~b"}}
	allowed := []tc{
		// Rule 1: not git, worktree and add as words in that order.
		{temp: posix, command: "git worktree list"},
		{temp: posix, command: "git status # don't add a git worktree"},
		{temp: posix, command: "git worktree remove ../x"},
		{temp: posix, command: "git add backend/internal/cli/worktree_guard.go"},
		{temp: posix, command: "git add worktrees.md"},
		{temp: posix, command: "ls .git/worktrees && echo address"},
		{temp: posix, command: "gh pr checkout 12"},
		{temp: posix, command: `bash -c "git status"`},
		{temp: posix, command: `echo "unclosed`},
		{temp: posix, command: "git commit -F /tmp/msg.txt"},

		// Rule 2: the one plain line with a literal path under temp.
		{temp: posix, command: "git worktree add /tmp/ao-lab main"},
		{temp: posix, command: "git worktree add /tmp/ao-lab\n"},
		{temp: posix, command: "git worktree add -b ao/lab /tmp/ao-lab origin/main"},
		{temp: posix, command: "git worktree add --detach /tmp/ao-lab abc123"},
		{temp: posix, command: "git -C /home/a/repo worktree add /tmp/ao-lab"},
		{temp: posix, command: `git -C "/home/a/my repo" worktree add "/tmp/ao lab" main`},
		{temp: posix, command: "git worktree add '/tmp/ao-lab'"},
		{temp: posix, command: "git worktree add " + unixSession + "/lab"},
		{temp: windows, command: `git worktree add "C:\Users\a\AppData\Local\Temp\ao-lab" main`},
		{temp: windows, command: `git worktree add 'C:\Users\a\AppData\Local\Temp\ao-lab'`},
		{temp: windows, command: "git worktree add C:/Users/a/AppData/Local/Temp/ao-lab main"},
		{temp: windows, command: "git -C /c/Users/a/repo worktree add /c/Users/a/AppData/Local/Temp/ao-lab"},
		{temp: windows, command: "git worktree add /tmp/ao-lab main"},
		// A `~` inside a path is plain text: the GitHub runner's temp folder is C:\Users\RUNNER~1\...
		{temp: shortWin, command: `git worktree add "C:\Users\RUNNER~1\AppData\Local\Temp\ao-lab" main`},
		{temp: shortWin, command: "git worktree add C:/Users/RUNNER~1/AppData/Local/Temp/ao-lab main"},
		{temp: shortWin, command: "git worktree add /tmp/ao-lab main"},
		{temp: shortWin, powershell: true, command: `git worktree add C:\Users\RUNNER~1\AppData\Local\Temp\ao-lab main`},
		{temp: tildePosix, command: "git worktree add /tmp/a~b/ao-lab main"},
		{temp: windows, command: "git worktree add C:/Users/a/.ao/data/temp/p-1/lab"},
		{temp: windows, powershell: true, command: `git worktree add C:\Users\a\AppData\Local\Temp\ao-lab main`},
		{temp: windows, powershell: true, command: `git -C C:\Users\a\repo worktree add "C:\Users\a\.ao\data\temp\p-1\lab"`},
	}
	denied := []tc{
		// Rule 1: the words count wherever they are, in any case and over lines.
		{temp: posix, command: "GIT WorkTree ADD ../x"},
		{temp: posix, command: "git \\\n  worktree \\\n  add ../x"},
		{temp: posix, command: "git work\\\ntree add ../x"},
		{temp: windows, powershell: true, command: "git `\r\n worktree `\r\n add ..\\lab"},
		{temp: posix, command: "git    worktree\tadd ../x"},
		{temp: posix, command: "/usr/bin/git worktree add ../x"},
		{temp: windows, powershell: true, command: `& "C:\Program Files\Git\cmd\git.exe" worktree add C:\Users\a\AppData\Local\Temp\lab`},

		// Rule 2: a target that is not a literal absolute path under temp.
		{temp: posix, command: "git worktree add ../p-1-fix"},
		{temp: posix, command: "git worktree add lab main"},
		{temp: posix, command: "git worktree add /home/a/lab"},
		{temp: posix, command: "git worktree add /tmp"},
		{temp: posix, command: "git worktree add /tmpfoo/lab"},
		{temp: posix, command: "git worktree add /TMP/lab"},
		{temp: posix, command: "git worktree add /tmp/../home/a/lab"},
		{temp: posix, command: "git worktree add /tmp/a/../lab"},
		{temp: posix, command: "git -C /tmp/.. worktree add /tmp/lab"},
		{temp: posix, command: "git -C repo worktree add /tmp/lab"},
		{temp: posix, command: "git worktree add /home/a/.ao/data/temp/p-2/lab"},
		{temp: windows, command: `git worktree add "C:\Users\a\code\lab"`},
		{temp: windows, command: `git worktree add C:\Users\a\AppData\Local\Temp\ao-lab`}, // Bash eats the backslashes
		{temp: posix, command: `git worktree add /tmp/\.\./home/a/lab`},
		{temp: windows, powershell: true, command: "git worktree add /tmp/lab"},
		{temp: windows, powershell: true, command: `git worktree add ..\lab`},

		// Rule 2: anything that is not literal.
		{temp: posix, command: `git worktree add "$TMPDIR/lab"`},
		{temp: posix, command: "git worktree add '$TMPDIR/lab'"},
		{temp: posix, command: "git worktree add /tmp/$name"},
		{temp: posix, command: "git worktree add /tmp/`id`"},
		{temp: posix, command: "git worktree add /tmp/$(date)"},
		{temp: posix, command: "git worktree add /tmp/lab*"},
		{temp: posix, command: "git worktree add /tmp/lab?"},
		{temp: posix, command: "git worktree add /tmp/[ab]"},
		{temp: posix, command: "git worktree add /tmp/{a,b}"},
		{temp: posix, command: "git worktree add ~/lab"},
		{temp: posix, command: `git worktree add "~/lab"`},
		{temp: posix, command: "git worktree add /tmp/lab ~/x"},
		{temp: posix, command: "git worktree add /tmp/lab HEAD~1"},
		{temp: posix, command: `git worktree add "/tmp/"../home/a/lab`},
		{temp: posix, command: `git worktree add /tmp/lab "main"`},
		{temp: posix, command: `git worktree add "/tmp/o'brien"`},
		{temp: posix, command: "git worktree add \"/tmp/lab"},
		{temp: posix, command: `git -C "$main" worktree add /tmp/lab`},
		{temp: windows, powershell: true, command: `git worktree add "$env:TEMP\ao-lab"`},
		{temp: windows, powershell: true, command: `git worktree add %TEMP%\ao-lab`},

		// A word that can move the destination elsewhere.
		{temp: posix, command: `git worktree add --lock --reason x\ /tmp/lab ../lab`},
		{temp: posix, command: `git worktree add -b x\ /tmp/lab ../lab`},
		{temp: posix, command: `git worktree add /tmp/lab main\`},
		{temp: windows, powershell: true, command: `git worktree add --reason @none C:\Users\a\AppData\Local\Temp\lab ..\lab`},
		{temp: windows, command: `git -C "C:\repo\" worktree add /tmp/lab`},

		// Rule 2: anything beside the one line, or another shape of it.
		{temp: posix, command: "TMPDIR=/home/a git worktree add /tmp/lab"},
		{temp: posix, command: "cd /tmp && git worktree add lab"},
		{temp: posix, command: "git fetch && git worktree add /tmp/lab"},
		{temp: posix, command: "git worktree add /tmp/lab; git worktree add ../x"},
		{temp: posix, command: "git worktree add /tmp/lab\ngit status"},
		{temp: posix, command: "git worktree add \\\n/tmp/lab"},
		{temp: posix, command: "git worktree add /tmp/lab | tail -1"},
		{temp: posix, command: "git worktree add /tmp/lab > out.txt"},
		{temp: posix, command: "git worktree add /tmp/lab 2>&1"},
		{temp: posix, command: "git worktree add /tmp/lab &"},
		{temp: posix, command: "(git worktree add /tmp/lab)"},
		{temp: posix, command: "rtk git worktree add /tmp/lab"},
		{temp: posix, command: "git -c core.hooksPath=/x worktree add /tmp/lab"},
		{temp: posix, command: "git -C /a -C b worktree add /tmp/lab"},
		{temp: posix, command: "git worktree add --unknown-flag /tmp/lab"},
		{temp: posix, command: "git worktree add --help"},
		{temp: posix, command: "git worktree add /tmp/lab main extra"},

		// Cases from the review rounds: wrappers, nested shells, aliases,
		// substitutions and heredocs.
		{temp: posix, command: `echo "git worktree add ../x" | bash`},
		{temp: posix, command: "bash <<EOF\ngit worktree add ../x\nEOF"},
		{temp: posix, command: "cat <<EOF\ngit worktree add ../x"},
		{temp: posix, command: "ssh host git worktree add ../x"},
		{temp: posix, command: "find . -maxdepth 1 -exec git worktree add ../x ;"},
		{temp: posix, command: "nice -n 5 git worktree add ../x"},
		{temp: posix, command: "sudo -u bob git worktree add ../x"},
		{temp: posix, command: "timeout 30 git worktree add ../x"},
		{temp: posix, command: "env -i FOO=1 git worktree add ../x"},
		{temp: posix, command: "echo ../x | xargs -I {} git worktree add {}"},
		{temp: posix, command: `xargs sh -c "git worktree add ../x"`},
		{temp: posix, command: "if git worktree add ../x; then true; fi"},
		{temp: posix, command: "for n in a b; do git worktree add /tmp/$n; done"},
		{temp: posix, command: `bash -c "git worktree add /tmp/lab"`},
		{temp: posix, command: `eval "git worktree add ../x"`},
		{temp: posix, command: "x=`git worktree add ../x`"},
		{temp: posix, command: `git worktree $verb add`},
		{temp: posix, command: "git -c alias.w='worktree add' w ../x"},
		{temp: posix, command: `git config alias.w "worktree add"`},
		{temp: windows, powershell: true, command: `cmd /c git worktree add ..\lab`},
		{temp: windows, powershell: true, command: `pwsh -Command git worktree add ..\lab`},
		{temp: windows, powershell: true, command: `$out = git worktree add C:\Users\a\AppData\Local\Temp\lab`},

		// Text that only speaks of the words: refused on purpose.
		{temp: posix, command: `git commit -m "never git worktree add ../x"`},
		{temp: posix, command: `git log --grep "worktree add"`},
		{temp: posix, command: `grep -rn "git worktree add" docs`},
		{temp: posix, command: `gh pr create --body "no more git worktree add"`},
		{temp: posix, command: "cat <<'EOF'\ngit worktree add ../x\nEOF"},
		{temp: posix, command: "echo git worktree add ../x"},
		{temp: windows, powershell: true, command: "Write-Host git worktree add ..\\lab"},
	}
	for _, c := range allowed {
		if refusesWorktreeCommand(c.temp, c.command, c.powershell) {
			t.Errorf("refused, want allowed: %q (powershell=%v)", c.command, c.powershell)
		}
	}
	for _, c := range denied {
		if !refusesWorktreeCommand(c.temp, c.command, c.powershell) {
			t.Errorf("allowed, want refused: %q (powershell=%v)", c.command, c.powershell)
		}
	}
	// The refusal names the way out for text.
	for _, want := range []string{"git commit -F", "--body-file"} {
		if !strings.Contains(worktreeDenyReason, want) {
			t.Errorf("reason does not mention %q", want)
		}
	}
}

// A link inside temp that leads elsewhere does not make a path temporary.
func TestWorktreeTempFollowsLinks(t *testing.T) {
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

	// Only this test's own folder counts: outside lies under the real temp.
	folders := currentTempFolders("p-1")
	folders.roots = []string{temp}
	slash := filepath.ToSlash
	// A differently cased sibling is another directory outside Windows.
	cased := currentTempFolders("p-1")
	cased.roots = []string{filepath.Join(temp, "lab-root")}
	if got, want := cased.contains(slash(temp)+"/LAB-ROOT/lab"), runtime.GOOS == "windows"; got != want {
		t.Errorf("case-distinct sibling: contains = %v, want %v", got, want)
	}
	for _, tc := range []struct {
		target string
		want   bool
	}{
		{target: slash(temp) + "/lab", want: true},
		{target: slash(temp) + "/new/lab", want: true},
		{target: slash(link) + "/lab"},
		{target: slash(link) + "/new/lab"},
		{target: slash(link) + "/../lab"},
	} {
		if got := folders.contains(tc.target); got != tc.want {
			t.Errorf("contains(%q) = %v, want %v", tc.target, got, tc.want)
		}
	}
}

func TestHooks_RefusesOnlyWorkerWorktrees(t *testing.T) {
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
