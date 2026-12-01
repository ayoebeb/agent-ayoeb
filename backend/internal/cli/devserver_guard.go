package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// This file refuses a Claude worker's shell command that clearly starts a dev
// server: everything runs from the orchestrator's staging worktree. The matcher
// is deliberately narrow; a command it does not understand passes.

const devServerDenyReason = "Run this via the orchestrator: ao staging runs servers from the orchestrator's staging worktree, " +
	"and workers do not start long-running servers. Commit your work, report it done and ask for testing " +
	"(name what to check and the .ao/launch.json configuration); the orchestrator runs `ao staging sync` and `ao staging start`. " +
	"This includes `ao preview start`. Tests, builds, one-shot commands and `ao preview <file or url>` are fine."

const devServerLookupTimeout = 5 * time.Second

// claudePreToolUseDenyOutput is Claude Code's PreToolUse decision: the hook
// blocks the tool call and hands the reason back to the model.
type claudePreToolUseDenyOutput struct {
	HookSpecificOutput struct {
		HookEventName            string `json:"hookEventName"`
		PermissionDecision       string `json:"permissionDecision"`
		PermissionDecisionReason string `json:"permissionDecisionReason"`
	} `json:"hookSpecificOutput"`
}

// refuseWorkerDevServer writes a deny decision when a Claude worker is about to
// start a dev server in a project that keeps servers in staging. Any lookup
// failure allows the call: a hook must never break the agent. It reports whether
// it wrote a decision.
func (c *commandContext) refuseWorkerDevServer(ctx context.Context, agent, event, sessionID string, payload []byte) bool {
	if domain.AgentHarness(agent) != domain.HarnessClaudeCode || event != "pre-tool-use" || os.Getenv(caller.ShellTerminalEnv) != "" {
		return false
	}
	var p struct {
		ToolName  string `json:"tool_name"`
		ToolInput struct {
			Command         string `json:"command"`
			RunInBackground bool   `json:"run_in_background"`
		} `json:"tool_input"`
	}
	if json.Unmarshal(normalizeHookPayload(payload), &p) != nil || (p.ToolName != "Bash" && p.ToolName != "PowerShell") {
		return false
	}
	if !startsDevServer(p.ToolInput.Command, p.ToolName == "PowerShell", p.ToolInput.RunInBackground) {
		return false
	}
	lookup, cancel := context.WithTimeout(ctx, devServerLookupTimeout)
	defer cancel()
	sess, err := c.fetchScopedSession(lookup, sessionID, "")
	if err != nil || sess.Kind != string(domain.KindWorker) || sess.ProjectID == "" {
		return false
	}
	project, err := c.fetchProjectDetails(lookup, sess.ProjectID)
	if err != nil || (project.Config != nil && project.Config.WorkersMayStartServers) {
		return false
	}
	var out claudePreToolUseDenyOutput
	out.HookSpecificOutput.HookEventName = "PreToolUse"
	out.HookSpecificOutput.PermissionDecision = "deny"
	out.HookSpecificOutput.PermissionDecisionReason = devServerDenyReason
	if err := json.NewEncoder(c.deps.Out).Encode(out); err != nil {
		c.reportHookFailure(agent, event, sessionID, fmt.Errorf("write dev server refusal: %w", err))
	}
	return true
}

// literalMark stands in shellSegment.marked for a character that does not expand.
const literalMark = 0

// shellSegment is one simple command of a shell line.
type shellSegment struct {
	words []string
	// marked is words with literalMark in place of each quoted or escaped
	// character that the shell therefore does not expand.
	marked     []string
	background bool
	// before is every operator and newline since the previous command.
	before string
}

var (
	bashHeredocPattern = regexp.MustCompile(`(^|[^<])<<-?[ \t]*\\?['"]?([A-Za-z_][A-Za-z0-9_]*)`)
	hereStringPattern  = regexp.MustCompile(`(?s)@(?:'[ \t]*\r?\n.*?\r?\n'@|"[ \t]*\r?\n.*?\r?\n"@)`)
	envAssignPattern   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)
)

// stripHeredocs removes heredoc bodies, which are data rather than commands.
func stripHeredocs(command string) string {
	var out []string
	var pending []string
	for _, line := range strings.Split(command, "\n") {
		if len(pending) > 0 {
			if strings.TrimSpace(line) == pending[0] {
				pending = pending[1:]
			}
			continue
		}
		out = append(out, line)
		for _, m := range bashHeredocPattern.FindAllStringSubmatch(line, -1) {
			pending = append(pending, m[2])
		}
	}
	return strings.Join(out, "\n")
}

// splitShellCommand breaks a command line into simple commands, honouring
// quotes and comments well enough to tell a command from text it mentions.
func splitShellCommand(command string, powershell bool) []shellSegment {
	command = strings.ReplaceAll(command, "\r\n", "\n")
	if powershell {
		command = hereStringPattern.ReplaceAllString(command, " ")
		command = strings.ReplaceAll(command, "@(", " ")
	} else {
		command = stripHeredocs(command)
	}
	escape := byte('\\')
	if powershell {
		escape = '`'
	}

	var segments []shellSegment
	var words, marked []string
	var word, mark strings.Builder
	inWord := false
	endWord := func() {
		if inWord {
			words, marked = append(words, word.String()), append(marked, mark.String())
			word.Reset()
			mark.Reset()
			inWord = false
		}
	}
	pending := ""
	endSegment := func(background bool, operator string) {
		endWord()
		if len(words) > 0 {
			segments = append(segments, shellSegment{words: words, marked: marked, background: background, before: pending})
			words, marked, pending = nil, nil, ""
		}
		pending += operator
	}
	// put appends one character of the current word; literal says the shell
	// takes it as it is. A `~` only ever expands at the start of a word.
	put := func(b byte, literal bool) {
		word.WriteByte(b)
		if literal && (b == '$' || b == '%' || (b == '~' && mark.Len() == 0)) {
			b = literalMark
		}
		mark.WriteByte(b)
		inWord = true
	}
	add := func(b byte) { put(b, false) }
	for i := 0; i < len(command); i++ {
		ch := command[i]
		next := byte(0)
		if i+1 < len(command) {
			next = command[i+1]
		}
		switch {
		case ch == escape && next == '\n':
			i++
		case ch == escape && next != 0 && (powershell || strings.IndexByte(" \"'\\;&|()#", next) >= 0):
			put(next, true)
			i++
		case ch == '\'' || ch == '"':
			inWord = true
			for i++; i < len(command) && command[i] != ch; i++ {
				escaped := false
				if ch == '"' && command[i] == escape && i+1 < len(command) && (powershell || strings.IndexByte("\"\\$`", command[i+1]) >= 0) {
					i++
					escaped = true
				}
				// Double quotes still expand variables, but never `~`.
				put(command[i], ch == '\'' || escaped || command[i] == '~')
			}
		case ch == '#' && !inWord:
			for i+1 < len(command) && command[i+1] != '\n' {
				i++
			}
		case ch == ' ' || ch == '\t':
			endWord()
		case ch == '\n' || ch == ';' || ch == '(' || ch == ')' || ((ch == '{' || ch == '}') && !inWord):
			endSegment(false, string(ch))
		case ch == '|':
			operator := "|"
			if next == '|' {
				operator = "||"
				i++
			}
			endSegment(false, operator)
		case ch == '&' && next == '&':
			i++
			endSegment(false, "&&")
		case ch == '&' && (next == '>' || (i > 0 && (command[i-1] == '>' || command[i-1] == '<'))):
			add(ch)
		case ch == '&':
			// PowerShell's leading & is the call operator, not a job.
			endSegment(true, "&")
		default:
			add(ch)
		}
	}
	endSegment(false, "")
	return segments
}

// startsDevServer reports whether command clearly starts a dev server.
// background marks a call the tool itself detaches.
func startsDevServer(command string, powershell, background bool) bool {
	return shellStartsDevServer(command, powershell, background, 0)
}

func shellStartsDevServer(command string, powershell, background bool, depth int) bool {
	if depth > 3 {
		return false
	}
	for _, segment := range splitShellCommand(command, powershell) {
		if wordsStartDevServer(segment.words, powershell, background || segment.background, depth) {
			return true
		}
	}
	return false
}

func commandName(word string) string {
	if i := strings.LastIndexAny(word, `/\`); i >= 0 {
		word = word[i+1:]
	}
	word = strings.ToLower(word)
	for _, ext := range []string{".exe", ".cmd", ".bat", ".ps1"} {
		word = strings.TrimSuffix(word, ext)
	}
	return word
}

// skipFlags drops leading options; valued names the ones whose value is the
// next word.
func skipFlags(words []string, valued ...string) []string {
	for len(words) > 0 && strings.HasPrefix(words[0], "-") {
		flag := words[0]
		words = words[1:]
		if flag == "--" {
			break
		}
		if len(words) > 0 && slices.Contains(valued, flag) {
			words = words[1:]
		}
	}
	return words
}

func firstArg(words []string, valued ...string) string {
	if rest := skipFlags(words, valued...); len(rest) > 0 {
		return strings.ToLower(rest[0])
	}
	return ""
}

func oneOf(value string, options ...string) bool { return slices.Contains(options, value) }

func wordsStartDevServer(words []string, powershell, background bool, depth int) bool {
	viaRunner := false
	// Peel off assignments and wrappers that run the rest of the line.
	for len(words) > 0 {
		if envAssignPattern.MatchString(words[0]) {
			words = words[1:]
			continue
		}
		name := commandName(words[0])
		second := ""
		if len(words) > 1 {
			second = words[1]
		}
		switch {
		// `command -v vite` only asks whether vite exists.
		case name == "command" && (second == "-v" || second == "-V"):
			return false
		case name == "rtk":
			words = words[1:]
			if len(words) > 0 && words[0] == "bypass" {
				words = words[1:]
			}
		case oneOf(name, "nohup", "exec", "time", "command", "setsid", "sudo", "env", "cross-env", "winpty", "stdbuf"):
			words = skipFlags(words[1:])
		case oneOf(name, "npx", "bunx"):
			viaRunner = true
			words = skipFlags(words[1:], "-p", "--package")
		case oneOf(name, "pnpm", "yarn", "npm") && oneOf(second, "dlx", "exec"):
			viaRunner = true
			words = skipFlags(words[2:], "-p", "--package")
		case (name == "bundle" && second == "exec") || (oneOf(name, "poetry", "uv", "pipenv", "rye") && second == "run"):
			words = skipFlags(words[2:])
		default:
			return commandStartsDevServer(name, words[1:], powershell, background, viaRunner, depth)
		}
	}
	return false
}

// aoStartsDevServer recognises `ao preview start`, which runs a server from the
// caller's own worktree. Every other ao command passes, including `ao staging`
// and `ao preview <file or url>`.
func aoStartsDevServer(args []string) bool {
	if slices.Contains(args, "--help") || slices.Contains(args, "-h") {
		return false
	}
	rest := skipFlags(args)
	return len(rest) > 1 && rest[0] == "preview" && firstArg(rest[1:]) == "start"
}

func commandStartsDevServer(name string, args []string, powershell, background, viaRunner bool, depth int) bool {
	switch name {
	case "ao":
		return aoStartsDevServer(args)
	case "timeout":
		// A time limit makes a command a one-shot, except `ao preview start`:
		// its server keeps running in the daemon after the command ends.
		rest := skipFlags(args, "-s", "--signal", "-k", "--kill-after")
		return len(rest) > 1 && commandName(rest[1]) == "ao" && aoStartsDevServer(rest[2:])
	case "bash", "sh", "zsh":
		for i, arg := range args {
			if oneOf(arg, "-c", "-lc", "-ic") && i+1 < len(args) {
				return shellStartsDevServer(args[i+1], false, background, depth+1)
			}
		}
		return false
	case "pwsh", "powershell":
		for i, arg := range args {
			if oneOf(strings.ToLower(arg), "-c", "-command") && i+1 < len(args) {
				return shellStartsDevServer(strings.Join(args[i+1:], " "), true, background, depth+1)
			}
		}
		return false
	case "cmd":
		for i, arg := range args {
			if oneOf(strings.ToLower(arg), "/c", "/k", "//c", "//k") && i+1 < len(args) {
				return shellStartsDevServer(strings.Join(args[i+1:], " "), true, background, depth+1)
			}
		}
		return false
	case "start-process", "saps":
		return startProcessStartsDevServer(args, depth)
	case "start":
		if powershell {
			return startProcessStartsDevServer(args, depth)
		}
		return false
	}
	if slices.Contains(args, "--help") || slices.Contains(args, "--version") {
		return false
	}
	first := firstArg(args)
	switch name {
	case "npm", "pnpm", "yarn", "bun":
		return packageManagerStartsDevServer(name, args, powershell, background, depth)
	case "next":
		return oneOf(first, "dev", "start")
	case "vite":
		return !slices.Contains(args, "build") && !slices.Contains(args, "optimize") && !slices.Contains(args, "-v") && !slices.Contains(args, "-h")
	case "ng":
		return oneOf(first, "serve", "s")
	case "nuxt", "nuxi", "astro":
		return oneOf(first, "dev", "start", "preview")
	case "remix":
		return oneOf(first, "dev", "vite:dev")
	case "gatsby":
		return oneOf(first, "develop", "serve")
	case "react-scripts", "nest":
		return first == "start"
	case "vue-cli-service", "webpack":
		return first == "serve"
	case "svelte-kit", "wrangler":
		return first == "dev"
	case "storybook":
		return first == "dev"
	case "expo":
		return first == "start"
	case "electron-forge", "electron-vite":
		return oneOf(first, "start", "dev", "preview")
	case "nodemon", "ts-node-dev", "webpack-dev-server", "start-storybook", "http-server", "live-server", "uvicorn", "gunicorn", "hypercorn", "daphne":
		return true
	case "serve":
		return viaRunner || first != ""
	case "rails":
		return oneOf(first, "s", "server")
	case "flask":
		return firstArg(args, "--app", "-A", "--env-file") == "run"
	case "php":
		return slices.Contains(args, "-S") || (first == "artisan" && slices.Contains(args, "serve"))
	case "python", "python3", "py":
		return pythonStartsDevServer(args, background, depth)
	case "django-admin":
		return first == "runserver"
	case "hugo":
		return oneOf(first, "server", "serve")
	case "jekyll":
		return oneOf(first, "serve", "server", "s")
	case "mkdocs":
		return first == "serve"
	case "dotnet":
		return first == "watch" && !slices.Contains(args, "test")
	case "node", "deno", "tsx", "ts-node":
		return background && runsServerScript(args)
	}
	return false
}

var serverScriptPattern = regexp.MustCompile(`^(dev-?)?(server?)\.([cm]?[jt]s|py)$`)

// runsServerScript recognises a script named like a server; only asked for
// backgrounded commands, where that is what it is for.
func runsServerScript(args []string) bool {
	for _, arg := range args {
		if serverScriptPattern.MatchString(commandName(arg)) {
			return true
		}
	}
	return false
}

func pythonStartsDevServer(args []string, background bool, depth int) bool {
	for i, arg := range args {
		if arg == "-m" && i+1 < len(args) {
			module := args[i+1]
			if module == "http.server" {
				return true
			}
			return commandStartsDevServer(module, args[i+2:], false, background, false, depth+1)
		}
		if commandName(arg) == "manage.py" {
			return slices.Contains(args[i+1:], "runserver")
		}
	}
	return background && runsServerScript(args)
}

func isDevScript(script string) bool {
	script = strings.ToLower(script)
	base, suffix, _ := strings.Cut(script, ":")
	if !oneOf(base, "dev", "start", "serve", "preview") {
		return false
	}
	for _, oneShot := range []string{"build", "test", "e2e", "lint", "check", "type", "migrate", "setup", "clean", "seed", "install", "gen", "db"} {
		if strings.Contains(suffix, oneShot) {
			return false
		}
	}
	return true
}

func packageManagerStartsDevServer(manager string, args []string, powershell, background bool, depth int) bool {
	valued := []string{"--prefix", "--filter", "--dir", "--cwd", "--workspace", "-C"}
	switch manager {
	case "npm":
		valued = append(valued, "-w")
	case "pnpm":
		valued = append(valued, "-F")
	}
	rest := skipFlags(args, valued...)
	if manager == "yarn" && len(rest) > 2 && rest[0] == "workspace" {
		rest = skipFlags(rest[2:], valued...)
	}
	if len(rest) == 0 {
		return false
	}
	sub := rest[0]
	if oneOf(sub, "run", "run-script", "rum") {
		script := skipFlags(rest[1:], valued...)
		if len(script) == 0 {
			return false
		}
		return isDevScript(script[0]) || (manager == "bun" && background && runsServerScript(script))
	}
	if manager == "npm" {
		return sub == "start"
	}
	if isDevScript(sub) {
		return true
	}
	// yarn, pnpm and bun also run a local binary by name.
	return wordsStartDevServer(rest, powershell, background, depth+1)
}

// startProcessStartsDevServer rebuilds the command PowerShell's Start-Process
// would launch from its FilePath and ArgumentList.
func startProcessStartsDevServer(args []string, depth int) bool {
	var file string
	var rest []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch lower := strings.ToLower(arg); {
		case lower == "-filepath" && i+1 < len(args):
			i++
			file = args[i]
		case oneOf(lower, "-argumentlist", "-args"):
		case oneOf(lower, "-workingdirectory", "-windowstyle", "-redirectstandardoutput", "-redirectstandarderror", "-redirectstandardinput", "-verb", "-credential"):
			i++
		case oneOf(lower, "-nonewwindow", "-passthru", "-wait", "-usenewenvironment", "/b", "/min"):
		case file == "":
			file = arg
		default:
			rest = append(rest, strings.FieldsFunc(arg, func(r rune) bool { return r == ',' || r == ' ' })...)
		}
	}
	if file == "" {
		return false
	}
	return wordsStartDevServer(append([]string{file}, rest...), true, true, depth+1)
}
