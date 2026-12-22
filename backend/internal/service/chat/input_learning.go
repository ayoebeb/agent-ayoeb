package chat

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/autopilotlearn"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// InputAnswerRecorder hears the owner's answer to a question form an agent asked in
// a chat, so what they chose can be learned. It must not block or fail the answer.
// *autopilotlearn.Service satisfies it, as it does for a declared wait.
type InputAnswerRecorder interface {
	RecordAnswer(ctx context.Context, project, session, question, answer string)
}

// SetInputAnswerRecorder binds who learns from answered question forms. Optional.
func (s *Service) SetInputAnswerRecorder(r InputAnswerRecorder) { s.inputRecorder = r }

// inputDecision turns an answered question form into the question and the answer the
// owner gave. Only an accepted form is a choice: a declined or cancelled one decided
// nothing, and a URL request is consent to open a page, not a decision.
func inputDecision(asked ports.ChatInputRequest, response ports.ChatInputResponse) (question, answer string, ok bool) {
	if asked.Mode != ports.ChatInputModeForm || response.Action != ports.ChatInputActionAccept {
		return "", "", false
	}
	question = strings.TrimSpace(asked.Message)
	if question == "" || len(response.Content) == 0 {
		return "", "", false
	}
	properties, _ := asked.Schema["properties"].(map[string]any)
	keys := make([]string, 0, len(response.Content))
	for key := range response.Content {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	lines := make([]string, 0, len(keys))
	for _, key := range keys {
		value := strings.TrimSpace(formatInputValue(response.Content[key]))
		if value == "" {
			continue
		}
		label := key
		field, found := properties[key].(map[string]any)
		if found {
			if title, _ := field["title"].(string); strings.TrimSpace(title) != "" {
				label = strings.TrimSpace(title)
			}
		}
		// A password or secret field, or one named for a key, token or PIN that holds a
		// free value, is never learned: the whole answer is left out.
		choices := fieldChoices(field)
		if found && secretField(field) || autopilotlearn.AskedForSecret(label, value, choices) || autopilotlearn.AskedForSecret(key, value, choices) {
			return "", "", false
		}
		if len(keys) == 1 {
			lines = append(lines, value)
		} else {
			lines = append(lines, label+": "+value)
		}
	}
	if len(lines) == 0 {
		return "", "", false
	}
	return question, strings.Join(lines, "\n"), true
}

func formatInputValue(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case []any:
		parts := make([]string, 0, len(x))
		for _, item := range x {
			if text := strings.TrimSpace(formatInputValue(item)); text != "" {
				parts = append(parts, text)
			}
		}
		return strings.Join(parts, ", ")
	default:
		return fmt.Sprint(x)
	}
}

// secretField reports whether a form field is marked to hold a secret: format password,
// or write-only (a value the form takes but never shows back).
func secretField(field map[string]any) bool {
	if format, _ := field["format"].(string); strings.EqualFold(strings.TrimSpace(format), "password") {
		return true
	}
	writeOnly, _ := field["writeOnly"].(bool)
	return writeOnly
}

// fieldChoices are the values a field offers (enum, or oneOf with const), which are
// plain choices even when the field is named for a token or a PIN.
func fieldChoices(field map[string]any) []string {
	var out []string
	if list, ok := field["enum"].([]any); ok {
		for _, item := range list {
			out = append(out, fmt.Sprint(item))
		}
	}
	if list, ok := field["oneOf"].([]any); ok {
		for _, item := range list {
			if entry, ok := item.(map[string]any); ok {
				if c, has := entry["const"]; has {
					out = append(out, fmt.Sprint(c))
				}
			}
		}
	}
	return out
}
