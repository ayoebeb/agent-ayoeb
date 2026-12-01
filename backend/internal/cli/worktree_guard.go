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
	"regexp"
	"runtime"
	"slices"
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
	host, kind := currentShellHost(), bashShell
	if p.ToolName == "PowerShell" {
		kind = powerShell
	}
	if !addsWorktreeOutsideTemp(host, kind, host.resolve(kind, "", p.CWD), p.ToolInput.Command, 0) {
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

// shellKind is the shell a command line is written for.
type shellKind int

const (
	bashShell shellKind = iota
	powerShell
	cmdShell
)

// shellHost is what the matcher knows about the machine the shell runs on.
type shellHost struct {
	// windows reads backslashes as separators, and Git Bash's /tmp and /c/... as
	// the temp folder and the C: drive.
	windows bool
	// foldCase compares paths without regard to case, as the filesystem does.
	foldCase bool
	temp     string
	// alsoTemp are further temp folders the machine has.
	alsoTemp []string
	// env holds the variables a temp path may start with, by upper-case name.
	env map[string]string
	// physical follows the links on a path the way the filesystem would. It
	// returns "" when it cannot, and nil leaves paths as written.
	physical func(string) string
}

func currentShellHost() shellHost {
	home, _ := os.UserHomeDir()
	env := map[string]string{"HOME": home}
	for _, name := range []string{"TMPDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "LOCALAPPDATA"} {
		if value := os.Getenv(name); value != "" {
			env[name] = value
		}
	}
	windows := runtime.GOOS == "windows"
	var alsoTemp []string
	if !windows {
		alsoTemp = []string{"/tmp", "/var/tmp", "/private/tmp"}
	}
	return shellHost{
		alsoTemp: alsoTemp,
		windows:  windows,
		foldCase: windows || runtime.GOOS == "darwin",
		temp:     os.TempDir(),
		env:      env,
		physical: physicalPath,
	}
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

func (h shellHost) slashed(p string) string {
	if h.windows {
		return strings.ReplaceAll(p, `\`, "/")
	}
	return p
}

var (
	leadingShellVar = regexp.MustCompile(`^(?:\$\{([A-Za-z_]+)\}|\$([A-Za-z_]+(?::[A-Za-z_]+)?)|%([A-Za-z_]+)%|(~))(/|$)`)
	unresolvedVar   = regexp.MustCompile("[$`\x00]|%[A-Za-z_]+%")
	msysDrive       = regexp.MustCompile(`^/(?:cygdrive/)?([A-Za-z])(/|$)`)
)

// variable expands the match of leadingShellVar as the given shell would.
func (h shellHost) variable(kind shellKind, m []string) (string, bool) {
	braced, plain, percent, tilde := m[1], m[2], m[3], m[4]
	name := ""
	switch {
	case tilde != "" && kind == bashShell: // elsewhere git gets it literally
		name = "HOME"
	case kind == bashShell:
		name = braced + plain // names are case-sensitive
	case kind == powerShell && strings.EqualFold(plain, "home"):
		name = "HOME"
	case kind == powerShell && len(plain) > 4 && strings.EqualFold(plain[:4], "env:"):
		name = strings.ToUpper(plain[4:])
	case kind == cmdShell:
		name = strings.ToUpper(percent)
	}
	value, ok := h.env[name]
	return value, ok && value != ""
}

// resolve returns target as an absolute path from dir, or "" when it cannot
// tell. `..` is left in place for underTemp to follow.
func (h shellHost) resolve(kind shellKind, dir, target string) string {
	if target == "" || target == "-" {
		return ""
	}
	target = h.slashed(target)
	if m := leadingShellVar.FindStringSubmatch(target); m != nil {
		value, ok := h.variable(kind, m)
		if !ok {
			return ""
		}
		target = h.slashed(value) + "/" + target[len(m[0]):]
	}
	if unresolvedVar.MatchString(target) {
		return ""
	}
	if h.windows && kind == bashShell {
		if target == "/tmp" || strings.HasPrefix(target, "/tmp/") {
			target = h.slashed(h.temp) + target[len("/tmp"):]
		}
		target = msysDrive.ReplaceAllString(target, "$1:$2")
	}
	switch {
	case strings.HasPrefix(target, "/"), h.windows && len(target) > 1 && target[1] == ':':
		return target
	case dir == "":
		return ""
	}
	return dir + "/" + target
}

// underTemp reports whether an absolute path lies under temp both as written and
// where its links lead.
func (h shellHost) underTemp(target string) bool {
	if target == "" {
		return false
	}
	follow := func(p string) string {
		if h.physical == nil {
			return p
		}
		return h.slashed(h.physical(p))
	}
	normal := func(p string) string {
		if p == "" {
			return ""
		}
		p = path.Clean(p)
		if h.foldCase {
			p = strings.ToLower(p)
		}
		return p
	}
	var roots []string
	for _, temp := range append([]string{h.slashed(h.temp)}, h.alsoTemp...) {
		roots = append(roots, normal(temp), normal(follow(temp)))
	}
	under := func(p string) bool {
		return slices.ContainsFunc(roots, func(root string) bool {
			return root != "" && strings.HasPrefix(p, root+"/")
		})
	}
	return under(normal(target)) && under(normal(follow(target)))
}

// runsOtherText are the commands that can change any variable unseen.
var runsOtherText = []string{"source", ".", "eval", "iex", "invoke-expression"}

// trusting returns host without the variables command may change, so that a path
// starting with one is unknown. The hook knows only their values from before the
// command; a name used in any way but reading it counts as a change.
func (h shellHost) trusting(kind shellKind, command string) shellHost {
	for _, segment := range splitShellCommand(command, kind != bashShell) {
		if words := commandWords(segment.words); len(words) > 0 && slices.Contains(runsOtherText, strings.ToLower(words[0])) {
			h.env = nil
			return h
		}
	}
	env := map[string]string{}
	for name, value := range h.env {
		if !mayChange(kind, command, name) {
			env[name] = value
		}
	}
	h.env = env
	return h
}

// mayChange reports whether command uses name other than as `$name`, `${name}`,
// `$env:name` or `%name%`, or assigns to one of those. A name inside a path or a
// longer word is not a use.
func mayChange(kind shellKind, command, name string) bool {
	// PowerShell also spells the provider path `Env:\NAME`.
	command = strings.NewReplacer(`env:\`, "env:", `Env:\`, "env:", "env:/", "env:").Replace(command)
	if kind != bashShell {
		command, name = strings.ToUpper(command), strings.ToUpper(name)
	}
	inWord := func(b byte) bool {
		return b == '_' || (b >= '0' && b <= '9') || (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
	}
	inPath := func(b byte) bool { return strings.IndexByte(`/\.-`, b) >= 0 }
	for from := 0; ; {
		at := strings.Index(command[from:], name)
		if at < 0 {
			return false
		}
		at += from
		from = at + len(name)
		before, after := command[:at], command[from:]
		if (before != "" && inWord(before[len(before)-1])) || (after != "" && inWord(after[0])) {
			continue
		}
		rest, read := after, false
		switch {
		case strings.HasSuffix(before, "$"), strings.HasSuffix(strings.ToLower(before), "$env:"):
			read = true
		case strings.HasSuffix(before, "${") && strings.HasPrefix(after, "}"),
			strings.HasSuffix(before, "%") && strings.HasPrefix(after, "%"):
			rest, read = after[1:], true
		}
		if read {
			rest = strings.TrimLeft(rest, " \t")
			if strings.HasPrefix(rest, "+=") || (strings.HasPrefix(rest, "=") && !strings.HasPrefix(rest, "==")) {
				return true
			}
			continue
		}
		if (before != "" && inPath(before[len(before)-1])) || (after != "" && inPath(after[0])) {
			continue
		}
		return true
	}
}

// addsWorktreeOutsideTemp reports whether command runs `git worktree add` with a
// target that is not under temp. A `cd` counts only along `&&`: after anything
// else (`;`, a pipe, `||`, the end of a subshell) the directory is unknown.
func addsWorktreeOutsideTemp(host shellHost, kind shellKind, dir, command string, depth int) bool {
	if depth > 3 {
		return false
	}
	// A nested shell inherits what the outer line already made untrusted.
	host = host.trusting(kind, command)
	moved := false
	for _, segment := range splitShellCommand(command, kind != bashShell) {
		if before := strings.ReplaceAll(segment.before, "\n", ""); moved && before != "&&" &&
			(kind != powerShell || before != "&&&") { // PowerShell's call operator
			dir = ""
		}
		// The marked words, so a quoted `$VAR` is not taken for its value.
		words := commandWords(segment.marked)
		if len(words) == 0 {
			continue
		}
		name, args := commandName(words[0]), words[1:]
		// The same words as written, for a nested shell to read again.
		written := segment.words[len(segment.words)-len(words):]
		switch name {
		case "git":
			if base, target, ok := gitWorktreeAddTarget(host, kind, dir, args); ok && !host.underTemp(host.resolve(kind, base, target)) {
				return true
			}
		case "cd", "pushd", "chdir", "sl", "set-location", "push-location":
			moved = true
			rest := skipFlags(args)
			// A piped or conditional cd, or a negated one, may not apply.
			if len(rest) == 0 || strings.Contains(segment.before, "|") || slices.Contains(segment.words, "!") {
				dir = ""
			} else {
				dir = host.resolve(kind, dir, rest[0])
			}
		case "popd", "pop-location":
			moved, dir = true, ""
		case "bash", "sh", "zsh", "pwsh", "powershell", "cmd":
			nested, child, ok := nestedShellCommand(name, written[1:])
			if ok && addsWorktreeOutsideTemp(host, child, dir, nested, depth+1) {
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
func nestedShellCommand(name string, args []string) (command string, kind shellKind, ok bool) {
	for i, arg := range args {
		if i+1 >= len(args) {
			break
		}
		switch flag := strings.ToLower(arg); name {
		case "bash", "sh", "zsh":
			if oneOf(flag, "-c", "-lc", "-ic") {
				return args[i+1], bashShell, true
			}
		case "pwsh", "powershell":
			if oneOf(flag, "-c", "-command") {
				return strings.Join(args[i+1:], " "), powerShell, true
			}
		case "cmd":
			if oneOf(flag, "/c", "/k", "//c", "//k") {
				return strings.Join(args[i+1:], " "), cmdShell, true
			}
		}
	}
	return "", bashShell, false
}

// gitWorktreeAddTarget reads `git [-C dir] worktree add [flags] <path> [commit]`
// and returns the directory the path is relative to, and the path.
func gitWorktreeAddTarget(host shellHost, kind shellKind, dir string, args []string) (base, target string, ok bool) {
	base = dir
	for len(args) > 0 && strings.HasPrefix(args[0], "-") {
		switch {
		case args[0] == "-C" && len(args) > 1:
			base = host.resolve(kind, base, args[1])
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
