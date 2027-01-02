package daemon

import (
	"context"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	mailsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/mail"
)

type scriptedSessions struct {
	out string
	err error
	id  domain.SessionID
}

func (s *scriptedSessions) RunNoToolsTask(_ context.Context, id domain.SessionID, _, _ string) (string, error) {
	s.id = id
	return s.out, s.err
}

func TestNoToolsRunnerMapsAnUncheckedChatToTheSafeError(t *testing.T) {
	ctx := context.Background()
	for _, err := range []error{chatsvc.ToolsetViolation{Found: "Bash"}, ports.ErrNoToolsUnchecked} {
		r := noToolsRunner{sessions: &scriptedSessions{err: err}, assistant: func() domain.SessionID { return "assistant-1" }}
		if _, got := r.Run(ctx, "s", "p"); !errors.Is(got, mailsvc.ErrUnsafeChat) {
			t.Fatalf("%v must become ErrUnsafeChat, got %v", err, got)
		}
	}
	sess := &scriptedSessions{out: "{}"}
	r := noToolsRunner{sessions: sess, assistant: func() domain.SessionID { return "assistant-1" }}
	if out, err := r.Run(ctx, "s", "p"); err != nil || out != "{}" || sess.id != "assistant-1" {
		t.Fatalf("a normal run goes through on the assistant's chat settings: %q %v %q", out, err, sess.id)
	}
	other := noToolsRunner{sessions: &scriptedSessions{err: errors.New("boom")}, assistant: func() domain.SessionID { return "assistant-1" }}
	if _, err := other.Run(ctx, "s", "p"); err == nil || errors.Is(err, mailsvc.ErrUnsafeChat) {
		t.Fatalf("another failure is not the safety error: %v", err)
	}
	none := noToolsRunner{sessions: sess, assistant: func() domain.SessionID { return "" }}
	if _, err := none.Run(ctx, "s", "p"); err == nil {
		t.Fatal("without an assistant chat nothing runs")
	}
}
