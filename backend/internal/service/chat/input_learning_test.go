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

func TestInputDecisionNeverLearnsSecrets(t *testing.T) {
	accept := func(content map[string]any) ports.ChatInputResponse {
		return ports.ChatInputResponse{Action: ports.ChatInputActionAccept, Content: content}
	}
	form := func(message string, fields map[string]any) ports.ChatInputRequest {
		return ports.ChatInputRequest{Mode: ports.ChatInputModeForm, Message: message, Schema: map[string]any{"properties": fields}}
	}
	cases := map[string]struct {
		asked ports.ChatInputRequest
		resp  ports.ChatInputResponse
	}{
		"format password": {
			form("Set up the account", map[string]any{"approach": map[string]any{"title": "Approach"}, "pw": map[string]any{"title": "Value", "format": "password"}}),
			accept(map[string]any{"approach": "patch", "pw": "letmein"}),
		},
		"write only": {
			form("Connect", map[string]any{"cred": map[string]any{"title": "Value", "writeOnly": true}}),
			accept(map[string]any{"cred": "abc"}),
		},
		"field titled API key": {
			form("Connect", map[string]any{"k": map[string]any{"title": "API key"}}),
			accept(map[string]any{"k": "abc123xyz"}),
		},
		"field keyed token": {
			form("Connect", map[string]any{"deployToken": map[string]any{"title": "Value"}}),
			accept(map[string]any{"deployToken": "x9y8z7w6v5"}),
		},
		"field titled PIN": {
			form("Unlock", map[string]any{"p": map[string]any{"title": "PIN"}}),
			accept(map[string]any{"p": "4821"}),
		},
	}
	for name, c := range cases {
		if q, a, ok := inputDecision(c.asked, c.resp); ok {
			t.Errorf("%s was learned: %q, %q", name, q, a)
		}
	}

	// A token field that offers choices, and a plain field, are still learned.
	choice := form("Connect", map[string]any{"e": map[string]any{"title": "Token expiry", "enum": []any{"1h", "24h"}}})
	if _, answer, ok := inputDecision(choice, accept(map[string]any{"e": "24h"})); !ok || answer != "24h" {
		t.Errorf("a token expiry choice was dropped: %q, %v", answer, ok)
	}
}
