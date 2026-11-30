package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"regexp"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// This file refuses a Claude worker's write into a Claude memory directory. The
// orchestrator keeps the project memory, and such a write sits outside the
// worktree, so it would stop the worker on a permission prompt. It is a guard
// rail, not a sandbox: it reads the target of the file tools and of plain shell
// writes, and lets through anything it does not understand.

const memoryDenyReason = "Workers do not write Claude memory files: the orchestrator keeps the project memory. " +
	"Put the note in `ao report --note` (for example `ao report --checkpoint --note \"...\"`, or in your `ao report --done` note) " +
	"and continue your task. Do not write it another way."

const memoryLookupTimeout = 5 * time.Second

// claudeMemoryPath matches a path inside a Claude project's memory, for the
// default config directory and for the accounts AO manages. The input is
// lower-cased with forward slashes.
var claudeMemoryPath = regexp.MustCompile(`(^|/)(\.claude|agent-accounts/claude/[^/]+)/projects/[^/]+/(memory(/|$)|memory\.md$)`)

type claudeToolDenyOutput struct {
	HookSpecificOutput struct {
		HookEventName            string `json:"hookEventName"`
		PermissionDecision       string `json:"permissionDecision"`
		PermissionDecisionReason string `json:"permissionDecisionReason"`
	} `json:"hookSpecificOutput"`
}

// refuseWorkerMemoryWrite writes a deny decision when a Claude worker is about
// to write a memory file. Any lookup failure allows the call: a hook must never
// break the agent.
func (c *commandContext) refuseWorkerMemoryWrite(ctx context.Context, agent, event, sessionID string, payload []byte) {
	if domain.AgentHarness(agent) != domain.HarnessClaudeCode || event != "pre-tool-use" || os.Getenv(caller.ShellTerminalEnv) != "" {
		return
	}
	if !writesClaudeMemory(payload) {
		return
	}
	lookup, cancel := context.WithTimeout(ctx, memoryLookupTimeout)
	defer cancel()
	sess, err := c.fetchScopedSession(lookup, sessionID, "")
	if err != nil || sess.Kind != string(domain.KindWorker) {
		return
	}
	var out claudeToolDenyOutput
	out.HookSpecificOutput.HookEventName = "PreToolUse"
	out.HookSpecificOutput.PermissionDecision = "deny"
	out.HookSpecificOutput.PermissionDecisionReason = memoryDenyReason
	if err := json.NewEncoder(c.deps.Out).Encode(out); err != nil {
		c.reportHookFailure(agent, event, sessionID, fmt.Errorf("write memory refusal: %w", err))
	}
}

// writesClaudeMemory reports whether a PreToolUse payload writes a memory file.
func writesClaudeMemory(payload []byte) bool {
	var p struct {
		CWD       string `json:"cwd"`
		ToolName  string `json:"tool_name"`
		ToolInput struct {
			FilePath string `json:"file_path"`
			Command  string `json:"command"`
		} `json:"tool_input"`
	}
	if json.Unmarshal(normalizeHookPayload(payload), &p) != nil {
		return false
	}
	switch p.ToolName {
	case "Edit", "Write", "MultiEdit":
		return isClaudeMemoryPath(p.CWD, p.ToolInput.FilePath)
	case "Bash", "PowerShell":
		return commandWritesClaudeMemory(p.CWD, p.ToolInput.Command, p.ToolName == "PowerShell")
	}
	return false
}

func slashed(p string) string { return strings.ToLower(strings.ReplaceAll(p, `\`, "/")) }

// isClaudeMemoryPath resolves target against dir and matches it.
func isClaudeMemoryPath(dir, target string) bool {
	if target == "" {
		return false
	}
	target, dir = slashed(target), slashed(dir)
	absolute := strings.HasPrefix(target, "/") || strings.HasPrefix(target, "~") ||
		strings.HasPrefix(target, "$") || (len(target) > 1 && target[1] == ':')
	if !absolute && dir != "" {
		target = dir + "/" + target
	}
	return claudeMemoryPath.MatchString(path.Clean(target))
}

// commandWritesClaudeMemory looks for a redirect, or a command that writes the
// files it is given, aimed at a memory path. It follows a plain `cd`.
func commandWritesClaudeMemory(dir, command string, powershell bool) bool {
	words := shellTokens(command, powershell)
	start := true
	for i := 0; i < len(words); i++ {
		word := words[i]
		switch {
		case word.operator && word.text == ">":
			if i+1 < len(words) && !words[i+1].operator {
				i++
				if isClaudeMemoryPath(dir, words[i].text) {
					return true
				}
			}
		case word.operator:
			start = true
		case start:
			start = false
			name, args := strings.ToLower(word.text), commandArgs(words[i+1:])
			switch name {
			case "tee", "tee-object", "set-content", "add-content", "out-file":
				for _, target := range writeTargets(args, name == "tee" && !powershell) {
					if isClaudeMemoryPath(dir, target) {
						return true
					}
				}
			case "cd", "set-location", "pushd":
				for _, next := range args {
					if strings.HasPrefix(next, "-") {
						continue
					}
					if isClaudeMemoryPath(dir, next) || strings.HasPrefix(next, "/") || strings.HasPrefix(next, "~") {
						dir = next
					} else {
						dir = path.Join(slashed(dir), slashed(next))
					}
					break
				}
			}
		}
	}
	return false
}

// commandArgs is the arguments of the command whose name precedes words,
// without its redirects.
func commandArgs(words []shellToken) []string {
	var args []string
	for i := 0; i < len(words); i++ {
		switch {
		case !words[i].operator:
			args = append(args, words[i].text)
		case words[i].text == ">":
			i++
		default:
			return args
		}
	}
	return args
}

// writeTargets is the files a writing command names. Unix tee writes every
// operand. A PowerShell writer takes its destination from the path parameter or
// else the first positional argument; everything else is a value, which may well
// mention a path.
func writeTargets(args []string, unixTee bool) []string {
	var named, positional []string
	for i := 0; i < len(args); i++ {
		if !strings.HasPrefix(args[i], "-") {
			positional = append(positional, args[i])
			continue
		}
		if unixTee {
			continue
		}
		flag, value, bound := strings.Cut(args[i][1:], ":")
		switch strings.ToLower(flag) {
		case "path", "literalpath", "filepath", "pspath", "lp":
			if !bound && i+1 < len(args) {
				i++
				value = args[i]
			}
			named = append(named, value)
		case "force", "nonewline", "append", "passthru", "noclobber", "whatif", "confirm", "asbytestream":
		default:
			if !bound {
				i++ // the parameter's value
			}
		}
	}
	switch {
	case unixTee:
		return positional
	case len(named) > 0:
		return named
	case len(positional) > 0:
		return positional[:1]
	}
	return nil
}

type shellToken struct {
	text     string
	operator bool
}

var heredocStart = regexp.MustCompile(`^<<-?[ \t]*\\?['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?`)

// shellTokens splits a command line into words and operators. Quoted text stays
// in its word and heredoc bodies are dropped, so text that only mentions a path
// is not taken for a write. ">" and ">>" are both ">"; every other separator
// ends the command.
func shellTokens(command string, powershell bool) []shellToken {
	command = strings.ReplaceAll(command, "\r\n", "\n")
	escape := byte('\\')
	if powershell {
		escape = '`'
	}
	var out []shellToken
	var word strings.Builder
	var heredocs []string
	inWord := false
	end := func() {
		if inWord {
			out = append(out, shellToken{text: word.String()})
			word.Reset()
			inWord = false
		}
	}
	operator := func(text string) {
		end()
		out = append(out, shellToken{text: text, operator: true})
	}
	for i := 0; i < len(command); i++ {
		ch := command[i]
		switch {
		case ch == escape && i+1 < len(command) && strings.IndexByte(" \"'\\>;&|\n", command[i+1]) >= 0:
			i++
			if command[i] != '\n' {
				word.WriteByte(command[i])
				inWord = true
			}
		case ch == '\'' || ch == '"':
			inWord = true
			for i++; i < len(command) && command[i] != ch; i++ {
				word.WriteByte(command[i])
			}
		case ch == '<' && !powershell && heredocStart.MatchString(command[i:]):
			end()
			m := heredocStart.FindStringSubmatch(command[i:])
			heredocs = append(heredocs, m[1])
			i += len(m[0]) - 1
		case ch == '>':
			// A leading file descriptor ("2>") is part of the redirect.
			if inWord && strings.Trim(word.String(), "0123456789&*") == "" {
				word.Reset()
				inWord = false
			}
			if i+1 < len(command) && (command[i+1] == '>' || command[i+1] == '|') {
				i++
			}
			operator(">")
		case ch == ' ' || ch == '\t':
			end()
		case ch == '\n':
			operator(";")
			for len(heredocs) > 0 && i+1 < len(command) {
				line, _, more := strings.Cut(command[i+1:], "\n")
				i += len(line)
				if more {
					i++
				}
				if strings.TrimSpace(line) == heredocs[0] {
					heredocs = heredocs[1:]
				}
			}
		case ch == '&' && i+1 < len(command) && command[i+1] == '>':
			end()
		case ch == ';' || ch == '|' || ch == '&' || ch == '(' || ch == ')':
			operator(";")
		default:
			word.WriteByte(ch)
			inWord = true
		}
	}
	end()
	return out
}
