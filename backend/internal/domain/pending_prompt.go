package domain

import (
	"encoding/json"
	"net/url"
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
	// URLConsent marks a question that only asks to open a URL; any other
	// question is a form whose accepted answer carries the fields.
	URLConsent bool
	Tool       string
	Summary    string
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
		p.URLConsent = d["inputMode"] == "url"
		link, _ := d["url"].(string)
		p.Target = promptURL(link)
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

// PromptTarget is the command, file or URL a tool input names. Anything else is
// the provider's raw arguments, which can hold credentials or private payloads,
// and is never copied: it yields nothing.
func PromptTarget(input any) string {
	fields, _ := input.(map[string]any)
	for _, key := range []string{"command", "file_path", "path", "notebook_path"} {
		if value, _ := fields[key].(string); value != "" {
			return value
		}
	}
	link, _ := fields["url"].(string)
	return promptURL(link)
}

// promptURL drops a URL's credentials, query and fragment, where tokens travel.
func promptURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	u.User, u.RawQuery, u.Fragment, u.RawFragment, u.ForceQuery = nil, "", "", "", false
	return u.String()
}
