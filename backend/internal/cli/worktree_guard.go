package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// This file refuses a Claude worker's `git worktree add`: AO records only the
// worktree it made for the session, so nothing ever removes an extra one. The
// rule is deny by default. The one thing allowed is a single plain command with
// every argument written out and its target an absolute path under temp.
// Nothing is expanded: what the hook cannot read as written is refused.

const worktreeDenyReason = "Workers do not add git worktrees: AO does not know an extra worktree, so nothing removes it. " +
	"Work in your own worktree. The one exception is an isolated lab for verifying the real desktop app, added by one plain " +
	"command on its own: `git worktree add <path> <branch>`, where <path> is written out in full and lies under the system " +
	"temp folder (here %s). No variables, `~`, globs, `cd`, chaining or aliases. " +
	"Remove the lab with `git worktree remove` when you are done, also when it failed."

const worktreeLookupTimeout = 5 * time.Second

// refuseWorkerWorktree writes a deny decision when a Claude worker is about to
// add a worktree in any way but the allowed one, and reports whether it did. A
// failed session lookup allows the call: a hook must never break the agent.
func (c *commandContext) refuseWorkerWorktree(ctx context.Context, agent, event, sessionID string, payload []byte) bool {
	if domain.AgentHarness(agent) != domain.HarnessClaudeCode || event != "pre-tool-use" || os.Getenv(caller.ShellTerminalEnv) != "" {
		return false
	}
	var p struct {
		ToolName  string `json:"tool_name"`
		ToolInput struct {
			Command string `json:"command"`
		} `json:"tool_input"`
	}
	if json.Unmarshal(normalizeHookPayload(payload), &p) != nil || (p.ToolName != "Bash" && p.ToolName != "PowerShell") {
		return false
	}
	powershell := p.ToolName == "PowerShell"
	if !addsWorktree(p.ToolInput.Command, powershell, 0) {
		return false
	}
	temp := currentTempFolders(sessionID)
	if target, ok := plainWorktreeTarget(p.ToolInput.Command, powershell); ok && temp.contains(target, powershell) {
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
	out.HookSpecificOutput.PermissionDecisionReason = fmt.Sprintf(worktreeDenyReason, os.TempDir())
	if err := json.NewEncoder(c.deps.Out).Encode(out); err != nil {
		c.reportHookFailure(agent, event, sessionID, fmt.Errorf("write worktree refusal: %w", err))
	}
	return true
}

// runsText are the programs whose arguments can be a command line themselves.
var runsText = []string{"bash", "sh", "zsh", "pwsh", "powershell", "cmd", "eval", "iex", "invoke-expression", "ssh"}

// commandWrappers run the rest of their line; each names the flags whose value
// is the next word. The shell's keywords are here too.
var commandWrappers = map[string][]string{
	"rtk": nil, "nohup": nil, "exec": nil, "time": nil, "command": nil, "builtin": nil, "setsid": nil, "winpty": nil, "chronic": nil,
	"sudo": {"-u", "-g", "-C", "-D", "-h", "-p"}, "env": {"-u", "-C", "-S"}, "stdbuf": {"-i", "-o", "-e"},
	"nice": {"-n"}, "ionice": {"-c", "-n"}, "timeout": {"-s", "--signal", "-k", "--kill-after"},
	"xargs": {"-I", "-n", "-P", "-L", "-d", "-E", "-a", "-s"},
	"if":    nil, "then": nil, "elif": nil, "else": nil, "while": nil, "until": nil, "do": nil, "!": nil,
}

// ranCommand drops what comes before the program a simple command runs:
// assignments, keywords and wrappers. The words after that program are its
// arguments, not commands.
func ranCommand(words []string, powershell bool) []string {
	for len(words) > 0 {
		if envAssignPattern.MatchString(words[0]) {
			words = words[1:]
			continue
		}
		// PowerShell's `$out = git ...`.
		if powershell && len(words) > 2 && strings.HasPrefix(words[0], "$") && words[1] == "=" {
			words = words[2:]
			continue
		}
		name := commandName(words[0])
		if name == "find" {
			at := slices.IndexFunc(words, func(w string) bool { return oneOf(w, "-exec", "-execdir", "-ok", "-okdir") })
			if at < 0 {
				return words
			}
			words = words[at+1:]
			continue
		}
		valued, wraps := commandWrappers[name]
		if !wraps {
			return words
		}
		words = skipFlags(words[1:], valued...)
		switch {
		case name == "rtk" && len(words) > 0 && (words[0] == "bypass" || words[0] == "proxy"):
			words = words[1:]
		case name == "timeout" && len(words) > 0:
			words = words[1:] // the duration
		}
	}
	return nil
}

// mentionsWorktree is all that can be said of text that cannot be read.
func mentionsWorktree(command string) bool {
	lower := strings.ToLower(command)
	return strings.Contains(lower, "git") && strings.Contains(lower, "worktree")
}

// parsable reports whether every quote, escape, here-string and heredoc closes.
func parsable(command string, powershell bool) bool {
	command = strings.ReplaceAll(command, "\r\n", "\n")
	escape := byte('\\')
	if powershell {
		escape = '`'
		command = hereStringPattern.ReplaceAllString(command, " ")
	} else {
		var open []string
		for _, line := range strings.Split(command, "\n") {
			if len(open) > 0 {
				if strings.TrimSpace(line) == open[0] {
					open = open[1:]
				}
				continue
			}
			for _, m := range bashHeredocPattern.FindAllStringSubmatch(line, -1) {
				open = append(open, m[2])
			}
		}
		if len(open) > 0 {
			return false
		}
		command = stripHeredocs(command)
	}
	for i := 0; i < len(command); i++ {
		switch ch := command[i]; {
		case ch == escape:
			if i+1 == len(command) {
				return false
			}
			i++
		case ch == '#' && (i == 0 || strings.IndexByte(" \t\n;", command[i-1]) >= 0):
			for i+1 < len(command) && command[i+1] != '\n' {
				i++
			}
		case ch == '\'' || ch == '"':
			// Bash takes everything between single quotes as it is.
			for i++; i < len(command) && command[i] != ch; i++ {
				if ch == '"' && command[i] == escape {
					i++
				}
			}
			if i >= len(command) {
				return false
			}
		}
	}
	return true
}

// nestedCommand returns the command line a recognised shell is given to run.
// fromInput marks a shell that reads its commands from a pipe or a heredoc.
func nestedCommand(name string, args []string) (command string, fromInput bool) {
	after := func(is func(flag string) bool) string {
		for i, arg := range args {
			if is(strings.ToLower(arg)) && i+1 < len(args) {
				return strings.Join(args[i+1:], " ")
			}
		}
		return ""
	}
	switch name {
	case "bash", "sh", "zsh":
		command = after(func(f string) bool {
			return strings.HasPrefix(f, "-") && !strings.HasPrefix(f, "--") && strings.Contains(f, "c")
		})
	case "pwsh", "powershell":
		// PowerShell accepts any shortening of -Command.
		const full = "-command"
		command = after(func(f string) bool { return len(f) > 1 && len(f) <= len(full) && full[:len(f)] == f })
	case "cmd":
		command = after(func(f string) bool { return oneOf(f, "/c", "/k", "//c", "//k") })
	case "eval", "iex", "invoke-expression":
		return strings.Join(args, " "), false
	case "ssh":
		if rest := skipFlags(args, "-i", "-p", "-o", "-l", "-F", "-J"); len(rest) > 1 {
			return strings.Join(rest[1:], " "), false
		}
		return "", false
	default:
		return "", false
	}
	// Only flags and redirects: the shell reads what to run from its input.
	fromInput = command == ""
	for i, arg := range args {
		if !strings.HasPrefix(arg, "-") && !strings.HasPrefix(arg, "<") && !strings.HasPrefix(arg, "/") &&
			(i == 0 || args[i-1] != "<<") {
			fromInput = false
		}
	}
	return command, fromInput
}

// addsWorktree reports whether a command line may run `git worktree add`. git
// counts only where it is run: first in a simple command, behind a wrapper, or
// in what a nested shell is given. Words that are another program's arguments do
// not. What it catches still has to pass as plain.
func addsWorktree(command string, powershell bool, depth int) bool {
	if depth > 3 || !parsable(command, powershell) {
		return mentionsWorktree(command)
	}
	line := command
	if !powershell {
		line = strings.ReplaceAll(line, "`", "\n") // Bash command substitution
	}
	for _, segment := range splitShellCommand(line, powershell) {
		words := ranCommand(segment.words, powershell)
		if len(words) == 0 {
			continue
		}
		name := commandName(words[0])
		if name == "git" && gitMayAddWorktree(words[1:]) {
			return true
		}
		if !slices.Contains(runsText, name) {
			continue
		}
		nested, fromInput := nestedCommand(name, words[1:])
		if fromInput && mentionsWorktree(command) {
			return true
		}
		if nested != "" && addsWorktree(nested, powershell || name == "pwsh" || name == "powershell", depth+1) {
			return true
		}
	}
	return false
}

// gitMayAddWorktree reads the arguments after `git`.
func gitMayAddWorktree(args []string) bool {
	unreadable := func(word string) bool { return strings.ContainsAny(word, "$`%") }
	for len(args) > 0 && strings.HasPrefix(args[0], "-") {
		switch {
		case oneOf(args[0], "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env") && len(args) > 1:
			if strings.Contains(args[1], "worktree") && strings.Contains(args[1], "alias.") {
				return true
			}
			args = args[2:]
		default:
			args = args[1:]
		}
	}
	if len(args) < 2 {
		return false
	}
	if args[0] == "config" {
		line := strings.Join(args, " ")
		return strings.Contains(line, "alias.") && strings.Contains(line, "worktree")
	}
	if args[0] != "worktree" || (args[1] != "add" && !unreadable(args[1])) {
		return false
	}
	return !slices.Contains(args[2:], "--help") && !slices.Contains(args[2:], "-h")
}

// plainWords splits a command line that holds nothing a shell would interpret:
// one command, quotes only around whole words, no expansion of any kind. A
// trailing `2>&1` is let through.
func plainWords(command string, powershell bool) ([]string, bool) {
	command = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(command), "2>&1"))
	forbidden := "$`*?[]{}()<>;|&#%!\r\n"
	if powershell {
		forbidden += ","
	} else {
		forbidden += `\`
	}
	var words []string
	for i := 0; i < len(command); {
		switch ch := command[i]; ch {
		case ' ', '\t':
			i++
		case '\'', '"':
			end := strings.IndexByte(command[i+1:], ch)
			if end < 0 {
				return nil, false
			}
			word := command[i+1 : i+1+end]
			i += end + 2
			// An escape inside double quotes would end them somewhere else.
			if strings.ContainsAny(word, "$`%\r\n") || (ch == '"' && !powershell && strings.HasSuffix(word, `\`)) ||
				(i < len(command) && command[i] != ' ' && command[i] != '\t') {
				return nil, false
			}
			words = append(words, word)
		default:
			end := strings.IndexAny(command[i:], " \t")
			if end < 0 {
				end = len(command) - i
			}
			word := command[i : i+end]
			i += end
			// `~`, `^` and `@` mean something only at the start of a word.
			if strings.ContainsAny(word, forbidden+`'"`) || strings.IndexByte("~^@", word[0]) >= 0 {
				return nil, false
			}
			words = append(words, word)
		}
	}
	return words, true
}

// plainWorktreeTarget returns the path of `git [-C dir] worktree add [flags]
// path [commit]` written as one plain command.
func plainWorktreeTarget(command string, powershell bool) (string, bool) {
	words, ok := plainWords(command, powershell)
	if !ok {
		return "", false
	}
	// rtk only shortens a command's output.
	if len(words) > 0 && words[0] == "rtk" {
		words = words[1:]
		if len(words) > 0 && (words[0] == "bypass" || words[0] == "proxy") {
			words = words[1:]
		}
	}
	if len(words) == 0 || (words[0] != "git" && words[0] != "git.exe") {
		return "", false
	}
	words = words[1:]
	for len(words) > 1 && words[0] == "-C" {
		words = words[2:]
	}
	if len(words) < 3 || words[0] != "worktree" || words[1] != "add" {
		return "", false
	}
	words = words[2:]
	for len(words) > 0 && strings.HasPrefix(words[0], "-") {
		switch words[0] {
		case "-b", "-B", "--reason":
			if len(words) < 2 {
				return "", false
			}
			words = words[2:]
		case "--detach", "-d", "--force", "-f", "--lock", "--no-checkout", "--checkout", "--quiet", "-q",
			"--guess-remote", "--no-guess-remote", "--track", "--no-track", "--orphan":
			words = words[1:]
		default:
			return "", false
		}
	}
	// The path, and at most the commit to check out.
	if len(words) < 1 || len(words) > 2 || (len(words) == 2 && strings.HasPrefix(words[1], "-")) {
		return "", false
	}
	return words[0], true
}

// tempFolders are the places a lab may be made.
type tempFolders struct {
	// windows reads backslashes as separators, and in Bash /tmp and /c/... as
	// Git Bash does: the temp folder and the C: drive.
	windows bool
	// foldCase compares paths without regard to case, as the filesystem does.
	foldCase bool
	// shellTemp is what Git Bash mounts at /tmp.
	shellTemp string
	roots     []string
	// physical follows the links on a path the way the filesystem would. It
	// returns "" when it cannot, and nil leaves paths as written.
	physical func(string) string
}

// currentTempFolders are the hook's temp folder, the system's own, and the temp
// folder AO gives this session.
func currentTempFolders(sessionID string) tempFolders {
	windows := runtime.GOOS == "windows"
	roots := []string{os.TempDir()}
	if windows {
		if local := os.Getenv("LOCALAPPDATA"); local != "" {
			roots = append(roots, filepath.Join(local, "Temp"))
		}
	} else {
		roots = append(roots, "/tmp", "/var/tmp", "/private/tmp")
	}
	if cfg, err := config.Load(); err == nil && cfg.DataDir != "" && sessionIDPattern.MatchString(sessionID) {
		roots = append(roots, filepath.Join(cfg.DataDir, "temp", sessionID))
	}
	return tempFolders{
		windows: windows, foldCase: windows || runtime.GOOS == "darwin",
		shellTemp: os.TempDir(), roots: roots, physical: physicalPath,
	}
}

// contains reports whether target is an absolute path under one of the roots,
// both as written and where its links lead.
func (t tempFolders) contains(target string, powershell bool) bool {
	slashed := func(p string) string {
		if t.windows {
			return strings.ReplaceAll(p, `\`, "/")
		}
		return p
	}
	target = slashed(target)
	if t.windows && !powershell {
		if target == "/tmp" || strings.HasPrefix(target, "/tmp/") {
			target = slashed(t.shellTemp) + target[len("/tmp"):]
		} else if len(target) > 2 && target[0] == '/' && target[2] == '/' {
			target = target[1:2] + ":" + target[2:]
		}
	}
	absolute := strings.HasPrefix(target, "/")
	if t.windows {
		absolute = len(target) > 2 && target[1] == ':' && target[2] == '/'
	}
	if !absolute {
		return false
	}
	follow := func(p string) string {
		if t.physical == nil {
			return p
		}
		return slashed(t.physical(p))
	}
	normal := func(p string) string {
		if p == "" {
			return ""
		}
		p = path.Clean(p)
		if t.foldCase {
			p = strings.ToLower(p)
		}
		return p
	}
	var roots []string
	for _, root := range t.roots {
		root = slashed(root)
		roots = append(roots, normal(root), normal(follow(root)))
	}
	under := func(p string) bool {
		return slices.ContainsFunc(roots, func(root string) bool {
			return root != "" && strings.HasPrefix(p, root+"/")
		})
	}
	return under(normal(target)) && under(normal(follow(target)))
}

// physicalPath follows every symlink and junction on name in order, so a `..`
// after a link leaves the link's destination. What does not exist yet is kept as
// written.
func physicalPath(name string) string {
	separator := string(filepath.Separator)
	split := func(p string) []string { return strings.Split(filepath.ToSlash(p), "/") }
	name = filepath.FromSlash(name)
	volume := filepath.VolumeName(name)
	current, parts := volume+separator, split(name[len(volume):])
	for hops := 0; len(parts) > 0; {
		part := parts[0]
		parts = parts[1:]
		switch part {
		case "", ".":
			continue
		case "..":
			current = filepath.Dir(current)
			continue
		}
		next := filepath.Join(current, part)
		info, err := os.Lstat(next)
		if errors.Is(err, fs.ErrNotExist) {
			current = next
			continue
		}
		if err != nil {
			return ""
		}
		// A junction is "irregular" rather than a symlink.
		if info.Mode()&(os.ModeSymlink|os.ModeIrregular) == 0 {
			current = next
			continue
		}
		target, err := os.Readlink(next)
		hops++
		if err != nil || hops > 40 {
			return ""
		}
		if linked := filepath.VolumeName(target); filepath.IsAbs(target) {
			current, target = linked+separator, target[len(linked):]
		} else if strings.HasPrefix(filepath.ToSlash(target), "/") {
			current = filepath.VolumeName(current) + separator
		}
		parts = append(split(target), parts...)
	}
	// Spell what exists the way the filesystem does (case, 8.3 short names).
	existing, rest := current, ""
	for {
		if spelled, err := filepath.EvalSymlinks(existing); err == nil {
			return filepath.Join(spelled, rest)
		}
		parent := filepath.Dir(existing)
		if parent == existing {
			return current
		}
		existing, rest = parent, filepath.Join(filepath.Base(existing), rest)
	}
}
