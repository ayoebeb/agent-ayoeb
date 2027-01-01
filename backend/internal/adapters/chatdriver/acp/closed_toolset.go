package acp

import (
	"sync/atomic"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// ToolsetReporter receives what a closed-toolset session says it can use: the
// names of its tools and of its tool servers. The daemon sets it; the assistant
// service compares it with the allowlist and ends the session on any extra.
type ToolsetReporter func(id domain.SessionID, tools, servers []string)

var toolsetReporter atomic.Pointer[ToolsetReporter]

// SetToolsetReporter completes daemon wiring before sessions start.
func SetToolsetReporter(report ToolsetReporter) {
	if report == nil {
		toolsetReporter.Store(nil)
		return
	}
	toolsetReporter.Store(&report)
}

func reportToolset(id domain.SessionID, tools, servers []string) {
	if report := toolsetReporter.Load(); report != nil {
		(*report)(id, tools, servers)
	}
}

// refuseClosedPermission answers a permission request of a closed-toolset
// session. The tools it may use are allowed up front, so a request is always for
// something outside the list: it is refused, never shown to the owner.
func refuseClosedPermission(options []acpsdk.PermissionOption) acpsdk.RequestPermissionResponse {
	for _, option := range options {
		if option.Kind == acpsdk.PermissionOptionKindRejectOnce || option.Kind == acpsdk.PermissionOptionKindRejectAlways {
			return acpsdk.RequestPermissionResponse{Outcome: acpsdk.NewRequestPermissionOutcomeSelected(option.OptionId)}
		}
	}
	return acpsdk.RequestPermissionResponse{Outcome: acpsdk.NewRequestPermissionOutcomeCancelled()}
}
