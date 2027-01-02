package daemon

import (
	"context"
	"errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	mailsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/mail"
)

// noToolsRunner is how mail understanding runs: one fresh chat with no tools,
// started by code, on the assistant's own chat settings. A chat whose empty tool
// list was not confirmed never gets any mail text.
type noToolsRunner struct {
	sessions interface {
		RunNoToolsTask(ctx context.Context, id domain.SessionID, systemPrompt, prompt string) (string, error)
	}
	assistant func() domain.SessionID
}

func (r noToolsRunner) Run(ctx context.Context, system, prompt string) (string, error) {
	id := r.assistant()
	if id == "" {
		return "", errors.New("the assistant has no chat yet")
	}
	out, err := r.sessions.RunNoToolsTask(ctx, id, system, prompt)
	var violation chatsvc.ToolsetViolation
	if errors.As(err, &violation) || errors.Is(err, ports.ErrNoToolsUnchecked) {
		return "", mailsvc.ErrUnsafeChat
	}
	return out, err
}
