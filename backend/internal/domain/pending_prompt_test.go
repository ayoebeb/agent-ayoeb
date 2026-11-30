package domain

import (
	"testing"
	"time"
)

func TestPromptTargetCopiesOnlyRecognizedFields(t *testing.T) {
	cases := []struct {
		name  string
		input any
		want  string
	}{
		{"command", map[string]any{"command": "npm test", "token": "s3cret"}, "npm test"},
		{"file", map[string]any{"file_path": "/repo/a.go", "new_string": "s3cret"}, "/repo/a.go"},
		{"url loses its secrets", map[string]any{"url": "https://user:s3cret@example.com/x?key=s3cret#s3cret"}, "https://example.com/x"},
		{"unrecognized arguments", map[string]any{"apiKey": "s3cret", "body": "private"}, ""},
		{"raw string", `{"apiKey":"s3cret"}`, ""},
		{"list", []any{"s3cret"}, ""},
		{"none", nil, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := PromptTarget(tc.input); got != tc.want {
				t.Fatalf("PromptTarget = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestChatPendingPromptKeepsRawArgumentsOut(t *testing.T) {
	p := ChatPendingPrompt("r1", ActivityKindApproval, "mcp__shop__order",
		[]byte(`{"toolName":"mcp__shop__order","input":{"apiKey":"s3cret"}}`), time.Time{})
	if p.Target != "" || p.Tool != "mcp__shop__order" || p.Summary != "mcp__shop__order" {
		t.Fatalf("prompt = %+v", p)
	}
	q := ChatPendingPrompt("r2", ActivityKindUserInput, "Sign in",
		[]byte(`{"url":"https://example.com/auth?token=s3cret"}`), time.Time{})
	if q.Target != "https://example.com/auth" {
		t.Fatalf("question target = %q", q.Target)
	}
}
