package domain

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"
)

// PendingPrompt is one approval or question a session waits on a person to
// answer. Tool, Summary, Target and Decisions are text the agent or an MCP server
// wrote: they are untrusted.
type PendingPrompt struct {
	// RequestID is empty for a prompt AO cannot list or answer itself, such as one
	// inside a terminal session.
	RequestID string
	// Question marks a request for input rather than a permission.
	Question bool
	Tool     string
	Summary  string
	// Target is the file, command or URL the prompt is about.
	Target    string
	Decisions []string
	Since     time.Time
}

// ChatPendingPrompt reads a pending approval or input activity of a Chat
// conversation.
func ChatPendingPrompt(requestID string, kind ActivityKind, summary string, detail []byte, since time.Time) PendingPrompt {
	var d map[string]any
	_ = json.Unmarshal(detail, &d)
	p := PendingPrompt{RequestID: requestID, Question: kind == ActivityKindUserInput, Summary: summary, Since: since}
	if p.Question {
		p.Target, _ = d["url"].(string)
		return p
	}
	p.Tool = ApprovalToolName(d)
	if input := d["input"]; input != nil {
		p.Target = PromptTarget(input)
	} else {
		p.Target, _ = d["command"].(string)
	}
	options, _ := d["decisions"].([]any)
	for _, item := range options {
		option, _ := item.(map[string]any)
		if id, _ := option["id"].(string); id != "" {
			p.Decisions = append(p.Decisions, id)
		}
	}
	return p
}

// ApprovalToolName names what is asking in an approval's detail. Claude reports
// its own tool name; the other drivers report a tool kind or the protocol method.
func ApprovalToolName(detail map[string]any) string {
	for _, key := range []string{"toolName", "providerToolName", "toolKind", "method"} {
		if name, _ := detail[key].(string); strings.TrimSpace(name) != "" {
			return name
		}
	}
	return ""
}

// PromptTarget is what a tool input is about: its command, file or URL, else the
// whole input on one line.
func PromptTarget(input any) string {
	if text, ok := input.(string); ok {
		return text
	}
	if fields, ok := input.(map[string]any); ok {
		for _, key := range []string{"command", "file_path", "path", "notebook_path", "url"} {
			if value, _ := fields[key].(string); value != "" {
				return value
			}
		}
		if len(fields) == 0 {
			return ""
		}
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if input == nil || enc.Encode(input) != nil {
		return ""
	}
	return strings.TrimSpace(buf.String())
}
