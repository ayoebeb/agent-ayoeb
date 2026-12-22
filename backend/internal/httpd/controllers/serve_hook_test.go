package controllers

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

// No test may read the machine's real Tailscale serve configuration.
func init() {
	readServeEntries = func(context.Context) ([]mobilebridge.ServeEntry, error) { return nil, nil }
}
