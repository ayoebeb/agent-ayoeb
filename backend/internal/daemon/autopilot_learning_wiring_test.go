package daemon

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestAskingTurnTextIgnoresLaterTurns(t *testing.T) {
	t0 := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	starts := map[string]time.Time{"before": t0, "asking": t0.Add(time.Minute), "followup": t0.Add(time.Hour)}
	say := func(turn string, role domain.MessageRole, text string) domain.ConversationMessage {
		return domain.ConversationMessage{TurnID: turn, Role: role, Text: text}
	}
	msgs := []domain.ConversationMessage{
		say("before", domain.MessageRoleAssistant, "old options"),
		say("asking", domain.MessageRoleUser, "report"),
		say("asking", domain.MessageRoleAssistant, "thinking"),
		say("asking", domain.MessageRoleAssistant, "the options"),
		say("followup", domain.MessageRoleAssistant, "other options"),
		say("queued", domain.MessageRoleUser, "not started"),
	}
	started := func(turn string) time.Time { return starts[turn] }
	if got := askingTurnText(msgs, started, t0.Add(2*time.Minute)); got != "the options" {
		t.Fatalf("got %q", got)
	}
	// The asking turn has said nothing yet: no options, not an older turn's.
	if got := askingTurnText(msgs[:2], started, t0.Add(2*time.Minute)); got != "" {
		t.Fatalf("got %q, want none", got)
	}
}
