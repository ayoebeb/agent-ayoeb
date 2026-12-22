package chat

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestInputDecisionKeepsOnlyAcceptedForms(t *testing.T) {
	form := ports.ChatInputRequest{
		Mode:    ports.ChatInputModeForm,
		Message: " Patch or refactor? ",
		Schema: map[string]any{"properties": map[string]any{
			"approach": map[string]any{"title": "Approach"},
			"scope":    map[string]any{"title": "Scope"},
		}},
	}
	accept := func(content map[string]any) ports.ChatInputResponse {
		return ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: content}
	}

	question, answer, ok := inputDecision(form, accept(map[string]any{"approach": "patch", "scope": []any{"api", "cli"}}))
	if !ok || question != "Patch or refactor?" || answer != "Approach: patch\nScope: api, cli" {
		t.Fatalf("two fields = %q, %q, %v", question, answer, ok)
	}
	if _, answer, ok := inputDecision(form, accept(map[string]any{"approach": "patch"})); !ok || answer != "patch" {
		t.Fatalf("one field should be the bare answer, got %q, %v", answer, ok)
	}

	for name, c := range map[string]struct {
		asked ports.ChatInputRequest
		resp  ports.ChatInputResponse
	}{
		"declined":     {form, ports.ChatInputResponse{Action: ports.ChatInputActionDecline}},
		"cancelled":    {form, ports.ChatInputResponse{Action: ports.ChatInputActionCancel}},
		"url consent":  {ports.ChatInputRequest{Mode: ports.ChatInputModeURL, Message: "Open the page", URL: "https://example.com"}, accept(map[string]any{"ok": "yes"})},
		"no question":  {ports.ChatInputRequest{Mode: ports.ChatInputModeForm}, accept(map[string]any{"a": "b"})},
		"empty answer": {form, accept(map[string]any{"approach": "  "})},
		"no content":   {form, accept(nil)},
	} {
		if q, a, ok := inputDecision(c.asked, c.resp); ok {
			t.Errorf("%s recorded a decision: %q, %q", name, q, a)
		}
	}
}
