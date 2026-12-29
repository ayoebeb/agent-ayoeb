package telemetrymeta

import "strings"

// NormalizeCommandPath canonicalizes command paths received from current CLIs
// and best-effort legacy loopback callers before cost-control classification.
func NormalizeCommandPath(commandPath string) string {
	return strings.ToLower(strings.Join(strings.Fields(commandPath), " "))
}

// IsRoutineInternalCLICommand reports whether a successful CLI invocation is
// routine desktop/agent plumbing rather than product usage.
func IsRoutineInternalCLICommand(commandPath string) bool {
	normalized := NormalizeCommandPath(commandPath)
	for _, routine := range routineInternalCLICommands {
		if normalized == routine || strings.HasPrefix(normalized, routine+" ") {
			return true
		}
	}
	return false
}

var routineInternalCLICommands = []string{
	"ao status",
	"ao session ls",
	"ao session top",
	"ao session get",
	"ao session history",
	"ao project ls",
	"ao project get",
	"ao orchestrator ls",
	"ao hooks",
	"ao pty-host",
	"ao browser-host",
	"ao unreal-provider",
	"ao codex-login",
	"ao claude-login",
}

// CLIActorType infers the actor for legacy loopback CLI telemetry requests that
// predate the explicit actor_type field. Unknown actor-less commands are treated
// as system activity so foreign/local automation cannot inflate DAU by default.
func CLIActorType(actorType, commandPath string) string {
	normalized := NormalizeCommandPath(commandPath)
	if _, ok := legacyActorlessSystemCLICommands[normalized]; ok {
		return "system"
	}

	switch actorType {
	case "agent", "user":
		return actorType
	case "system":
		return "system"
	}

	if _, ok := legacyActorlessUserCLICommands[normalized]; ok {
		return "user"
	}
	if normalized == "ao hooks" || normalized == "ao report" {
		return "agent"
	}
	return "system"
}

var legacyActorlessSystemCLICommands = map[string]struct{}{
	"ao agent-process":           {},
	"ao agent-process supervise": {},
	"ao browser-host":            {},
	"ao chat-host":               {},
	"ao completion":              {},
	"ao daemon":                  {},
	"ao help":                    {},
	"ao pty-host":                {},
	"ao start":                   {},
	"ao unreal-provider":         {},
}

var legacyActorlessUserCLICommands = map[string]struct{}{
	"ao agent":                      {},
	"ao agent ls":                   {},
	"ao automation":                 {},
	"ao automation create":          {},
	"ao automation delete":          {},
	"ao automation get":             {},
	"ao automation list":            {},
	"ao automation runs":            {},
	"ao automation update":          {},
	"ao browser":                    {},
	"ao browser act":                {},
	"ao browser check":              {},
	"ao browser click":              {},
	"ao browser console":            {},
	"ao browser dblclick":           {},
	"ao browser downloads":          {},
	"ao browser sign-in":            {},
	"ao browser sign-in ask-code":   {},
	"ao browser sign-in enter-code": {},
	"ao browser devtools":           {},
	"ao browser devtools close":     {},
	"ao browser devtools open":      {},
	"ao browser dialog":             {},
	"ao browser dialog accept":      {},
	"ao browser dialog dismiss":     {},
	"ao browser dialog status":      {},
	"ao browser drag":               {},
	"ao browser errors":             {},
	"ao browser fill":               {},
	"ao browser focus":              {},
	"ao browser frame":              {},
	"ao browser get":                {},
	"ao browser highlight":          {},
	"ao browser hover":              {},
	"ao browser network":            {},
	"ao browser network clear":      {},
	"ao browser network list":       {},
	"ao browser network start":      {},
	"ao browser network status":     {},
	"ao browser network stop":       {},
	"ao browser open":               {},
	"ao browser press":              {},
	"ao browser screenshot":         {},
	"ao browser scroll":             {},
	"ao browser scrollintoview":     {},
	"ao browser select":             {},
	"ao browser snapshot":           {},
	"ao browser tab":                {},
	"ao browser tab close":          {},
	"ao browser tab new":            {},
	"ao browser tab select":         {},
	"ao browser status":             {},
	"ao browser tabs":               {},
	"ao browser target":             {},
	"ao browser chrome":             {},
	"ao browser chrome remove":      {},
	"ao browser chrome setup":       {},
	"ao browser chrome status":      {},
	"ao browser type":               {},
	"ao browser uncheck":            {},
	"ao browser unhighlight":        {},
	"ao browser wait":               {},
	"ao cue":                        {},
	"ao cue create":                 {},
	"ao cue list":                   {},
	"ao dev":                        {},
	"ao dev import-projects":        {},
	"ao doctor":                     {},
	"ao import":                     {},
	"ao launch":                     {},
	"ao orchestrator":               {},
	"ao orchestrator done":          {},
	"ao pr":                         {},
	"ao pr merge":                   {},
	"ao pr resolve-comments":        {},
	"ao preview":                    {},
	"ao preview clear":              {},
	"ao preview start":              {},
	"ao preview status":             {},
	"ao preview stop":               {},
	"ao staging":                    {},
	"ao staging start":              {},
	"ao staging status":             {},
	"ao staging stop":               {},
	"ao staging sync":               {},
	"ao project":                    {},
	"ao project add":                {},
	"ao project rm":                 {},
	"ao project set-config":         {},
	"ao remote-host":                {},
	"ao remote-host status":         {},
	"ao remote-host enable":         {},
	"ao remote-host disable":        {},
	"ao remote-host link":           {},
	"ao render":                     {},
	"ao review":                     {},
	"ao review cancel":              {},
	"ao review ls":                  {},
	"ao review submit":              {},
	"ao review trigger":             {},
	"ao send":                       {},
	"ao session":                    {},
	"ao session claim-pr":           {},
	"ao session cleanup":            {},
	"ao session delete":             {},
	"ao session exit-agent":         {},
	"ao session kill":               {},
	"ao session rename":             {},
	"ao session resume-agent":       {},
	"ao session restore":            {},
	"ao session switch-account":     {},
	"ao agent accounts":             {},
	"ao spawn":                      {},
	"ao stop":                       {},
	"ao version":                    {},
	"ao notify-user":                {},
	"ao disk":                       {},
	"ao disk clean":                 {},
	"ao stand":                      {},
	"ao stand ls":                   {},
	"ao stand rm":                   {},
	"ao stand set":                  {},

	// Their own group so the longer keys do not re-align the list above.
	"ao session approvals":         {},
	"ao session approvals ls":      {},
	"ao session approvals resolve": {},

	"ao autopilot":          {},
	"ao autopilot advise":   {},
	"ao autopilot criteria": {},
	"ao autopilot decide":   {},
	"ao autopilot done":     {},
	"ao autopilot learn":    {},
	"ao autopilot log":      {},
	"ao autopilot park":     {},
	"ao autopilot resume":   {},
	"ao autopilot start":    {},
	"ao autopilot status":   {},
	"ao autopilot stop":     {},

	// Legacy commands observed in PostHog's current billing-period data.
	"ao handoff":                   {},
	"ao project orchestration get": {},
	"ao project orchestration set": {},
	"ao smoke list":                {},
	"ao smoke set":                 {},
}
