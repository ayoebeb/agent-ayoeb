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
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// This file refuses a Claude worker's `git worktree add`: AO records only the
// worktree it made for the session, so nothing ever removes an extra one.
//
// Threat model: workers are cooperative. This is a guard rail, not a security
// boundary. No shell syntax is parsed: a command that merely speaks of the words
// must be one strict line or it is refused. Such false refusals of text are
// accepted, and the reason names the way out. Deliberate evasion (aliases,
// scripts, words built at run time) is out of scope; the disk report lists every
// worktree that slips through.

const worktreeDenyReason = "Workers do not add git worktrees: AO does not know an extra worktree, so nothing removes it. " +
	"Work in your own worktree. The one exception is an isolated lab for verifying the real desktop app: run one plain line " +
	"and nothing else, `git worktree add <path> <branch>`, where <path> is written out in full and lies under the system " +
	"temp folder (here %s). No variables, `~`, `..`, globs, chaining, pipes or redirects. " +
	"Remove the lab with `git worktree remove` when you are done, also when it failed. " +
	"If the words are only text (a commit message, a PR body), write that text to a file with your file editing tool and " +
	"use `git commit -F <file>` or `gh ... --body-file <file>`."

const worktreeLookupTimeout = 5 * time.Second

var (
	// Both shells join a line that ends in their escape character.
	lineContinuations = strings.NewReplacer("\\\r\n", "", "\\\n", "", "`\r\n", " ", "`\n", " ")

	worktreeAddWords = regexp.MustCompile(`(?is)\bgit\b.*\bworktree\b.*\badd\b`)

	// plainWorktreeAdd is the one line that may add a worktree. It captures the
	// -C folder and the target.
	plainWorktreeAdd = func() *regexp.Regexp {
		// What a literal word may not hold, quoted or not.
		const special = "\\r\\n\"'$`();&|<>*?\\[\\]{}~"
		// A path word may not start with `~` (home expansion), but a `~` inside
		// it is plain text, like the 8.3 name C:\Users\RUNNER~1 of a CI temp folder.
		const pathSpecial = "\\r\\n\"'$`();&|<>*?\\[\\]{}"
		var (
			path = `("[^~` + pathSpecial + `][^` + pathSpecial + `]*"|'[^~` + pathSpecial + `][^` + pathSpecial + `]*'|` +
				`[^ \t~` + pathSpecial + `][^ \t` + pathSpecial + `]*)`
			// No escapes, and no PowerShell splat: either can move the target to
			// another word than the one checked.
			ref  = `[^-@ \t\\` + special + `][^ \t\\` + special + `]*`
			flag = `(?:(?:-b|-B|--reason)[ \t]+` + ref + `|--detach|-d|--force|-f|--lock|--no-checkout|--checkout|` +
				`--quiet|-q|--guess-remote|--no-guess-remote|--track|--no-track|--orphan)`
		)
		return regexp.MustCompile(`^git(?:[ \t]+-C[ \t]+` + path + `)?[ \t]+worktree[ \t]+add` +
			`(?:[ \t]+` + flag + `)*[ \t]+` + path + `(?:[ \t]+` + ref + `)?$`)
	}()
)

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
	if !refusesWorktreeCommand(currentTempFolders(sessionID), p.ToolInput.Command, p.ToolName == "PowerShell") {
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

// refusesWorktreeCommand allows a command that does not speak of adding a
// worktree, and the one plain line that adds one under temp.
func refusesWorktreeCommand(temp tempFolders, command string, powershell bool) bool {
	if !worktreeAddWords.MatchString(lineContinuations.Replace(command)) {
		return false
	}
	m := plainWorktreeAdd.FindStringSubmatch(strings.TrimSpace(command))
	if m == nil {
		return true
	}
	if dir := m[1]; dir != "" {
		if _, ok := temp.literalPath(dir, powershell); !ok {
			return true
		}
	}
	target, ok := temp.literalPath(m[2], powershell)
	return !ok || !temp.contains(target)
}

// tempFolders are the places a lab may be made.
type tempFolders struct {
	// windows reads backslashes as separators, and in Bash /tmp and /c/... as
	// Git Bash does: the temp folder and the C: drive.
	windows bool
	// foldCase compares paths without regard to case. Only on Windows: on macOS
	// it depends on the volume, so a path must be spelled as the root is.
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
		windows: windows, foldCase: windows,
		shellTemp: os.TempDir(), roots: roots, physical: physicalPath,
	}
}

func (t tempFolders) slashed(p string) string {
	if t.windows {
		return strings.ReplaceAll(p, `\`, "/")
	}
	return p
}

// literalPath reads a path word of the plain line. It returns it unquoted and
// slashed, and reports whether it is absolute and has no `..` segment.
func (t tempFolders) literalPath(word string, powershell bool) (string, bool) {
	if word[0] == '"' || word[0] == '\'' {
		// In Bash a `\"` does not close the quote.
		if !powershell && strings.HasSuffix(word, `\"`) {
			return "", false
		}
		word = word[1 : len(word)-1]
	} else if !powershell && strings.Contains(word, `\`) {
		return "", false // Bash eats it, so the path is not the one written
	}
	word = t.slashed(word)
	if t.windows && !powershell {
		if word == "/tmp" || strings.HasPrefix(word, "/tmp/") {
			word = t.slashed(t.shellTemp) + word[len("/tmp"):]
		} else if len(word) > 2 && word[0] == '/' && word[2] == '/' {
			word = word[1:2] + ":" + word[2:]
		}
	}
	absolute := strings.HasPrefix(word, "/")
	if t.windows {
		absolute = len(word) > 2 && word[1] == ':' && word[2] == '/'
	}
	return word, absolute && !slices.Contains(strings.Split(word, "/"), "..")
}

// contains reports whether an absolute slashed path is under one of the roots,
// both as written and where its links lead.
func (t tempFolders) contains(target string) bool {
	follow := func(p string) string {
		if t.physical == nil {
			return p
		}
		return t.slashed(t.physical(p))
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
	roots := make([]string, 0, 2*len(t.roots))
	for _, root := range t.roots {
		root = t.slashed(root)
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
