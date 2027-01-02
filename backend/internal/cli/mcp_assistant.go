package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
)

// The personal assistant's hands. Its chat has no shell and no built-in tools:
// `ao mcp` started with AO_ASSISTANT=1 offers these tools and nothing else (no
// html_preview, no computer use), and refuses every other call. The session is
// taken from AO_SESSION_ID, and the daemon accepts these routes only from the
// stored assistant session. Nothing here sends, pays, deletes, publishes or
// merges: a task for a project reaches that project's orchestrator only after
// the owner answers the card with "Ja, geef door".

// The assistant wire types mirror the daemon's DTOs.
type assistantCardRequest struct {
	Title          string   `json:"title"`
	Detail         string   `json:"detail,omitempty"`
	Category       string   `json:"category,omitempty"`
	Group          string   `json:"group,omitempty"`
	Due            string   `json:"due,omitempty"`
	Options        []string `json:"options,omitempty"`
	HandoffProject string   `json:"handoffProject,omitempty"`
	HandoffTask    string   `json:"handoffTask,omitempty"`
}

type assistantNoteRequest struct {
	Text   string `json:"text"`
	Source string `json:"source,omitempty"`
}

type assistantContextResponse struct {
	MemoryFolder string `json:"memoryFolder"`
	Projects     []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"projects"`
	Sessions []struct {
		ID      string `json:"id"`
		Project string `json:"project"`
		Kind    string `json:"kind"`
		Name    string `json:"name"`
		State   string `json:"state"`
	} `json:"sessions"`
	Cards []struct {
		Project     string `json:"project"`
		ProjectName string `json:"projectName"`
		ID          string `json:"id"`
		Title       string `json:"title"`
		Group       string `json:"group"`
		Category    string `json:"category"`
		Answered    bool   `json:"answered"`
		AgeDays     int    `json:"ageDays"`
	} `json:"cards"`
	Decisions []string `json:"decisions"`
	Notes     []string `json:"notes"`
}

// assistantToolNames are the tools of the assistant's `ao mcp`, in the order shown.
// service/assistant.ToolNames must list the same names (a test compares them).
var assistantToolNames = []string{
	"assistant_context", "assistant_card_set", "assistant_card_rm", "assistant_remember", "assistant_read",
}

// assistantMCPMode says this `ao mcp` process belongs to the assistant's chat.
func assistantMCPMode() bool { return os.Getenv(config.EnvAssistant) == "1" }

func objectSchema(required []string, props map[string]any) map[string]any {
	return map[string]any{"type": "object", "properties": props, "required": required, "additionalProperties": false}
}

func textProp(description string) map[string]any {
	return map[string]any{"type": "string", "description": description}
}

// assistantTools is what tools/list answers in the assistant's mode.
func assistantTools() []map[string]any {
	tool := func(name, title, description string, schema map[string]any, readOnly bool) map[string]any {
		return map[string]any{
			"name": name, "title": title, "description": description, "inputSchema": schema,
			"annotations": map[string]any{"title": title, "readOnlyHint": readOnly, "destructiveHint": false, "openWorldHint": false},
		}
	}
	return []map[string]any{
		tool("assistant_context", "Read what Ayo knows",
			"Shows every project's Stand cards, the projects and sessions with their state, what Ayo learned from the owner's earlier answers, and what you remember. Read it before you advise.",
			objectSchema(nil, map[string]any{}), true),
		tool("assistant_card_set", "Put a card on the Stand",
			"Add a card to the Stand, or update the card with the same id. The owner answers it there and nothing happens before that. "+
				"With handoff_project and handoff_task the card asks to hand that task to the project's orchestrator: the answers are fixed to \"Ja, geef door\" and \"Nee\", the owner sees the exact task, and Ayo sends it only on a yes to exactly this version of the card.",
			objectSchema([]string{"id", "title"}, map[string]any{
				"id":              textProp("Short slug of the card"),
				"title":           textProp("What it is, in plain Dutch"),
				"detail":          textProp("Short explanation"),
				"category":        map[string]any{"type": "string", "enum": []string{"decide", "test", "do", "later", "info"}},
				"group":           map[string]any{"type": "string", "enum": []string{"you", "others"}, "description": "\"you\" (default) or \"others\""},
				"due":             textProp("Day a later card comes back, YYYY-MM-DD"),
				"options":         map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Answer buttons"},
				"handoff_project": textProp("Project id (from assistant_context) whose orchestrator gets the task after a yes. A project name that is unique also works, in any case."),
				"handoff_task":    textProp("The task text, exactly as it will be sent"),
			}), false),
		tool("assistant_card_rm", "Remove one of your cards", "Remove one of your own cards from the Stand.",
			objectSchema([]string{"id"}, map[string]any{"id": textProp("Slug of the card")}), false),
		tool("assistant_remember", "Remember one short fact",
			"Remember one short line about the owner or their work. The owner can read, correct and delete every line. Never remember secrets.",
			objectSchema([]string{"text"}, map[string]any{"text": textProp("One line"), "source": textProp("Where you learned it, in a few words")}), false),
		tool("assistant_read", "Read a file or list a folder",
			"Read a text file, or list a folder, inside the owner's memory folder or your own folder. Nothing else can be read. A relative path starts in the memory folder.",
			objectSchema([]string{"path"}, map[string]any{"path": textProp("File or folder")}), true),
	}
}

// callAssistant runs one assistant tool. Every failure is a tool result the agent can read.
func (c *commandContext) callAssistant(ctx context.Context, name string, raw json.RawMessage) map[string]any {
	session := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if session == "" {
		return mcpToolError(errors.New("this tool only works from the assistant's own chat"))
	}
	var args map[string]any
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &args); err != nil {
			return mcpToolError(fmt.Errorf("invalid arguments: %w", err))
		}
	}
	str := func(key string) string { s, _ := args[key].(string); return strings.TrimSpace(s) }
	base := "assistant-sessions/" + url.PathEscape(session)
	switch name {
	case "assistant_context":
		var out assistantContextResponse
		if err := c.getJSON(ctx, base+"/context", &out); err != nil {
			return mcpToolError(err)
		}
		return map[string]any{"content": []any{mcpText(formatAssistantContext(out))}}
	case "assistant_card_set":
		id, title := str("id"), str("title")
		if id == "" || title == "" {
			return mcpToolError(errors.New("id and title are required"))
		}
		if (str("handoff_project") == "") != (str("handoff_task") == "") {
			return mcpToolError(errors.New("handoff_project and handoff_task go together"))
		}
		req := assistantCardRequest{
			Title: title, Detail: str("detail"), Category: str("category"), Group: str("group"), Due: str("due"),
			HandoffProject: str("handoff_project"), HandoffTask: str("handoff_task"),
		}
		if list, ok := args["options"].([]any); ok {
			for _, item := range list {
				if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
					req.Options = append(req.Options, strings.TrimSpace(s))
				}
			}
		}
		var out standSetResponse
		if err := c.putJSON(ctx, base+"/cards/"+url.PathEscape(id), req, &out); err != nil {
			return mcpToolError(err)
		}
		return map[string]any{"content": []any{mcpText(fmt.Sprintf("Card %q is on the Stand. Nothing happens until the owner answers.", id))}}
	case "assistant_card_rm":
		id := str("id")
		if id == "" {
			return mcpToolError(errors.New("id is required"))
		}
		var out standRemoveResponse
		if err := c.deleteJSON(ctx, base+"/cards/"+url.PathEscape(id), &out); err != nil {
			return mcpToolError(err)
		}
		if out.Removed {
			return map[string]any{"content": []any{mcpText(fmt.Sprintf("Removed %q.", id))}}
		}
		return map[string]any{"content": []any{mcpText(fmt.Sprintf("No card %q to remove.", id))}}
	case "assistant_remember":
		var out struct {
			ID string `json:"id"`
		}
		if err := c.postJSON(ctx, base+"/notes", assistantNoteRequest{Text: str("text"), Source: str("source")}, &out); err != nil {
			return mcpToolError(err)
		}
		return map[string]any{"content": []any{mcpText("Remembered.")}}
	case "assistant_read":
		var out struct {
			Text     string `json:"text"`
			MIMEType string `json:"mimeType"`
			Data     string `json:"data"`
		}
		if err := c.getJSON(ctx, base+"/read?path="+url.QueryEscape(str("path")), &out); err != nil {
			return mcpToolError(err)
		}
		content := []any{mcpText(out.Text)}
		if out.Data != "" && out.MIMEType != "" {
			content = append(content, map[string]any{"type": "image", "data": out.Data, "mimeType": out.MIMEType})
		}
		return map[string]any{"content": content}
	}
	return mcpToolError(fmt.Errorf("unknown tool %q", name))
}

func formatAssistantContext(out assistantContextResponse) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Projects (%d). Use the id for a handoff; a unique name also works:\n", len(out.Projects))
	for _, p := range out.Projects {
		fmt.Fprintf(&b, "- id: %s | name: %s\n", p.ID, p.Name)
	}
	fmt.Fprintf(&b, "\nOpen sessions (%d):\n", len(out.Sessions))
	for _, s := range out.Sessions {
		fmt.Fprintf(&b, "- %s [%s, %s] %s project=%s\n", s.ID, s.Kind, s.State, s.Name, s.Project)
	}
	fmt.Fprintf(&b, "\nStand cards (%d, oldest first):\n", len(out.Cards))
	for _, card := range out.Cards {
		state := "open"
		if card.Answered {
			state = "answered"
		}
		fmt.Fprintf(&b, "- %s/%s [%s %s, %d days, %s] %s\n", card.ProjectName, card.ID, card.Group, card.Category, card.AgeDays, state, card.Title)
	}
	if len(out.Decisions) > 0 {
		b.WriteString("\nWhat Ayo learned from the owner's decisions:\n")
		for _, d := range out.Decisions {
			fmt.Fprintf(&b, "- %s\n", d)
		}
	}
	if len(out.Notes) > 0 {
		b.WriteString("\nWhat you remember:\n")
		for _, n := range out.Notes {
			fmt.Fprintf(&b, "- %s\n", n)
		}
	}
	if out.MemoryFolder != "" {
		fmt.Fprintf(&b, "\nMemory folder (read only): %s\n", out.MemoryFolder)
	}
	return b.String()
}
