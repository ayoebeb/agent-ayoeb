package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// This file refuses a Claude worker's `git worktree add` outside the system temp
// folder: AO records only the worktree it made for the session, so nothing ever
// removes an extra one. A lab under temp stays possible. The target must be
// shown to lie under temp; one the matcher cannot resolve is refused, and the
// reason says to name it literally.

const worktreeDenyReason = "Workers do not add git worktrees: AO does not know an extra worktree, so nothing removes it. " +
	"Work in your own worktree. The one exception is an isolated lab for verifying the real desktop app: " +
	"create it under the system temp folder with the path written out (for example `git worktree add /tmp/ao-lab <branch>`, " +
	"or `$env:TEMP\\ao-lab` in PowerShell), and remove it with `git worktree remove` when you are done, also when it failed."

const worktreeLookupTimeout = 5 * time.Second

// refuseWorkerWorktree writes a deny decision when a Claude worker is about to
// add a worktree outside temp, and reports whether it did. Any lookup failure
// allows the call: a hook must never break the agent.
func (c *commandContext) refuseWorkerWorktree(ctx context.Context, agent, event, sessionID string, payload []byte) bool {
	if domain.AgentHarness(agent) != domain.HarnessClaudeCode || event != "pre-tool-use" || os.Getenv(caller.ShellTerminalEnv) != "" {
		return false
	}
	var p struct {
		CWD       string `json:"cwd"`
		ToolName  string `json:"tool_name"`
		ToolInput struct {
			Command string `json:"command"`
		} `json:"tool_input"`
	}
	if json.Unmarshal(normalizeHookPayload(payload), &p) != nil || (p.ToolName != "Bash" && p.ToolName != "PowerShell") {
		return false
	}
	powershell := p.ToolName == "PowerShell"
	paths := hostShellPaths(powershell)
	if !addsWorktreeOutsideTemp(paths.resolve("", p.CWD), p.ToolInput.Command, powershell, paths, 0) {
		return false
	}
	lookup, cancel := context.WithTimeout(ctx, worktreeLookupTimeout)
	defer cancel()
	sess, err := c.fetchScopedSession(lookup, sessionID, "")
	if err != nil || sess.Kind != string(domain.KindWorker) {
		return false
	}
	var out claudeToolDenyOutput
	out.HookSpecificOutput.HookEventName = "PreToolUse"
	out.HookSpecificOutput.PermissionDecision = "deny"
	out.HookSpecificOutput.PermissionDecisionReason = worktreeDenyReason
	if err := json.NewEncoder(c.deps.Out).Encode(out); err != nil {
		c.reportHookFailure(agent, event, sessionID, fmt.Errorf("write worktree refusal: %w", err))
	}
	return true
}

// shellPaths is what the matcher knows about the shell's filesystem. Every path
// in it, and every path it resolves, is lower-cased with forward slashes.
type shellPaths struct {
	tempRoots []string
	vars      map[string]string
	// msys reads Git Bash's /c/... as the c: drive.
	msys bool
}

func hostShellPaths(powershell bool) shellPaths {
	temp := os.TempDir()
	home, _ := os.UserHomeDir()
	roots := []string{temp}
	if resolved, err := filepath.EvalSymlinks(temp); err == nil {
		roots = append(roots, resolved)
	}
	// Git Bash's /tmp is the Windows temp folder; PowerShell's is C:\tmp.
	if !powershell || strings.HasPrefix(temp, "/") {
		roots = append(roots, "/tmp", "/var/tmp", "/private/tmp")
	}
	return newShellPaths(!powershell, map[string]string{
		"tmpdir": temp, "temp": temp, "tmp": temp,
		"home": home, "userprofile": home,
		"localappdata": os.Getenv("LOCALAPPDATA"),
	}, roots...)
}

func newShellPaths(msys bool, vars map[string]string, tempRoots ...string) shellPaths {
	p := shellPaths{vars: map[string]string{}, msys: msys}
	for name, value := range vars {
		if value != "" {
			p.vars[name] = path.Clean(slashed(value))
		}
	}
	for _, root := range tempRoots {
		if root != "" {
			p.tempRoots = append(p.tempRoots, path.Clean(slashed(root)))
		}
	}
	return p
}

var (
	leadingShellVar = regexp.MustCompile(`^(?:\$env:([a-z_]+)|\$\{([a-z_]+)\}|\$([a-z_]+)|%([a-z_]+)%|(~))(/|$)`)
	unresolvedVar   = regexp.MustCompile("[$`]|%[a-z_]+%")
	msysDrive       = regexp.MustCompile(`^/(?:cygdrive/)?([a-z])(/|$)`)
)

// resolve returns target as an absolute path from dir, or "" when it cannot tell.
func (p shellPaths) resolve(dir, target string) string {
	if target == "" || target == "-" {
		return ""
	}
	target = slashed(target)
	if m := leadingShellVar.FindStringSubmatch(target); m != nil {
		name := m[1] + m[2] + m[3] + m[4]
		if m[5] != "" {
			name = "home"
		}
		value, ok := p.vars[name]
		if !ok {
			return ""
		}
		target = value + "/" + target[len(m[0]):]
	}
	if unresolvedVar.MatchString(target) {
		return ""
	}
	if p.msys {
		target = msysDrive.ReplaceAllString(target, "$1:$2")
	}
	switch {
	case strings.HasPrefix(target, "/"), len(target) > 1 && target[1] == ':':
		return path.Clean(target)
	case dir == "":
		return ""
	}
	return path.Join(dir, target)
}

func (p shellPaths) underTemp(target string) bool {
	for _, root := range p.tempRoots {
		if strings.HasPrefix(target, root+"/") {
			return true
		}
	}
	return false
}

// addsWorktreeOutsideTemp reports whether command runs `git worktree add` with a
// target that is not under temp. It follows a plain `cd` along the line.
func addsWorktreeOutsideTemp(dir, command string, powershell bool, paths shellPaths, depth int) bool {
	if depth > 3 {
		return false
	}
	for _, segment := range splitShellCommand(command, powershell) {
		words := commandWords(segment.words)
		if len(words) == 0 {
			continue
		}
		name, args := commandName(words[0]), words[1:]
		switch name {
		case "git":
			if base, target, ok := gitWorktreeAddTarget(dir, args, paths); ok && !paths.underTemp(paths.resolve(base, target)) {
				return true
			}
		case "cd", "pushd", "chdir", "sl", "set-location", "push-location":
			if rest := skipFlags(args); len(rest) > 0 {
				dir = paths.resolve(dir, rest[0])
			} else {
				dir = ""
			}
		case "bash", "sh", "zsh", "pwsh", "powershell", "cmd":
			nested, nestedPowershell, ok := nestedShellCommand(name, args)
			if ok && addsWorktreeOutsideTemp(dir, nested, nestedPowershell, paths, depth+1) {
				return true
			}
		}
	}
	return false
}

// commandWords peels assignments, shell keywords and wrappers that run the rest
// of the line, leaving the command and its arguments.
func commandWords(words []string) []string {
	for len(words) > 0 {
		if envAssignPattern.MatchString(words[0]) {
			words = words[1:]
			continue
		}
		// PowerShell's `$out = git ...`.
		if len(words) > 2 && strings.HasPrefix(words[0], "$") && words[1] == "=" {
			words = words[2:]
			continue
		}
		switch commandName(words[0]) {
		case "rtk":
			words = words[1:]
			if len(words) > 0 && (words[0] == "bypass" || words[0] == "proxy") {
				words = words[1:]
			}
		case "nohup", "exec", "time", "command", "setsid", "sudo", "env", "winpty", "stdbuf",
			"if", "then", "elif", "else", "while", "until", "do", "!":
			words = skipFlags(words[1:])
		case "timeout":
			if words = skipFlags(words[1:], "-s", "--signal", "-k", "--kill-after"); len(words) > 0 {
				words = words[1:] // the duration
			}
		default:
			return words
		}
	}
	return nil
}

// nestedShellCommand is the command line a shell is asked to run.
func nestedShellCommand(name string, args []string) (command string, powershell, ok bool) {
	for i, arg := range args {
		if i+1 >= len(args) {
			break
		}
		switch flag := strings.ToLower(arg); name {
		case "bash", "sh", "zsh":
			if oneOf(flag, "-c", "-lc", "-ic") {
				return args[i+1], false, true
			}
		case "pwsh", "powershell":
			if oneOf(flag, "-c", "-command") {
				return strings.Join(args[i+1:], " "), true, true
			}
		case "cmd":
			if oneOf(flag, "/c", "/k", "//c", "//k") {
				return strings.Join(args[i+1:], " "), true, true
			}
		}
	}
	return "", false, false
}

// gitWorktreeAddTarget reads `git [-C dir] worktree add [flags] <path> [commit]`
// and returns the directory the path is relative to, and the path.
func gitWorktreeAddTarget(dir string, args []string, paths shellPaths) (base, target string, ok bool) {
	base = dir
	for len(args) > 0 && strings.HasPrefix(args[0], "-") {
		switch {
		case args[0] == "-C" && len(args) > 1:
			base = paths.resolve(base, args[1])
			args = args[2:]
		case oneOf(args[0], "-c", "--git-dir", "--work-tree", "--namespace", "--config-env") && len(args) > 1:
			args = args[2:]
		default:
			args = args[1:]
		}
	}
	if len(args) < 3 || args[0] != "worktree" || args[1] != "add" {
		return "", "", false
	}
	rest := args[2:]
	for i := 0; i < len(rest); i++ {
		switch arg := rest[i]; {
		case arg == "-h" || arg == "--help":
			return "", "", false
		case arg == "--":
			if i+1 < len(rest) {
				return base, rest[i+1], true
			}
			return "", "", false
		case arg == "--reason":
			i++
		case strings.HasPrefix(arg, "--"):
		case len(arg) > 1 && arg[0] == '-':
			// -b and -B take the branch name, also bundled as in -fb.
			if strings.HasSuffix(arg, "b") || strings.HasSuffix(arg, "B") {
				i++
			}
		default:
			return base, arg, true
		}
	}
	return "", "", false
}
