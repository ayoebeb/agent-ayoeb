package assistant

import (
	"context"
	"fmt"
	"log/slog"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	standsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

// The assistant has no shell, no file tools and no web: its chat is started with
// an empty list of built-in tools and one tool server, `ao mcp`, which offers the
// tools below and nothing else. The launch options live in the Claude driver
// (adapters/chatdriver/claudeacp); this file says which tools are allowed and
// checks what a started session really has (docs/adr/0009).
const (
	// ServerName is the one tool server the chat gets.
	ServerName = "ao"
	// ToolPrefix is how the harness names a tool of that server.
	ToolPrefix = "mcp__" + ServerName + "__"
	// auditServer is the harness adapter's own in-process server that reports
	// changed files. It offers one read-only report tool.
	auditServer = "claude_agent_acp"
)

// The assistant's tools, as `ao mcp` names them.
const (
	ToolContext  = "assistant_context"
	ToolCardSet  = "assistant_card_set"
	ToolCardRm   = "assistant_card_rm"
	ToolRemember = "assistant_remember"
	ToolRead     = "assistant_read"
)

// ToolNames lists the assistant's tools.
func ToolNames() []string {
	return []string{ToolContext, ToolCardSet, ToolCardRm, ToolRemember, ToolRead}
}

// AllowedWireTools are the tool names as the harness reports and authorizes them.
func AllowedWireTools() []string {
	out := make([]string, 0, len(ToolNames()))
	for _, name := range ToolNames() {
		out = append(out, ToolPrefix+name)
	}
	return out
}

// CheckToolset returns an error naming everything a session has that is not on
// the allowlist: a built-in tool, a tool of another server, another tool server.
func CheckToolset(tools, servers []string) error {
	var extra []string
	allowed := map[string]bool{}
	for _, name := range AllowedWireTools() {
		allowed[name] = true
	}
	for _, tool := range tools {
		if allowed[tool] || strings.HasPrefix(tool, "mcp__"+auditServer+"__") {
			continue
		}
		extra = append(extra, "tool "+tool)
	}
	for _, server := range servers {
		if server == ServerName || server == auditServer {
			continue
		}
		extra = append(extra, "tool server "+server)
	}
	if len(extra) == 0 {
		return nil
	}
	sort.Strings(extra)
	if len(extra) > 8 {
		extra = append(extra[:8], fmt.Sprintf("and %d more", len(extra)-8))
	}
	return fmt.Errorf("the assistant's session has more than its allowed tools: %s", strings.Join(extra, ", "))
}

// IsAssistant says whether a session is the assistant's chat. The session
// manager uses it to start that chat with the closed toolset, and to refuse
// changes that would loosen it (another harness, terminal mode).
func (s *Service) IsAssistant(rec domain.SessionRecord) bool { return s.isAssistantChat(rec) }

// ToolsetReport is called with what a started session reports it can use. Any
// extra ends the session, turns the assistant off and leaves one plain card on
// the Stand. It runs after every start, resume and account switch, because the
// harness reports its tools each time.
func (s *Service) ToolsetReport(ctx context.Context, id domain.SessionID, tools, servers []string) {
	if s.SessionID() == "" || id != s.SessionID() {
		return
	}
	// A new report starts from "not checked": the chat counts as checked only
	// when this report passes.
	s.verified.Store(domain.SessionID(""))
	if err := CheckToolset(tools, servers); err != nil {
		s.shutDown(ctx, err.Error())
		return
	}
	s.verified.Store(id)
}

// shutDown switches the assistant off, ends its chat and explains why on the
// Stand. What it remembers stays.
func (s *Service) shutDown(ctx context.Context, reason string) {
	ctx = context.WithoutCancel(ctx)
	s.mu.Lock()
	st, err := s.store.GetAssistantSettings(ctx)
	if err == nil {
		id := st.SessionID
		st.Enabled = false
		st.UpdatedAt = s.now()
		err = s.store.SaveAssistantSettings(ctx, st)
		s.mu.Unlock()
		if err == nil && id != "" && s.sessionsSvc() != nil {
			// The card first: the Stand takes the assistant's session as its owner.
			_, _, cardErr := s.standSvc().Set(ctx, id, standsvc.SetInput{
				ID: "assistant-stopped", Group: domain.StandGroupYou, Category: domain.StandCategoryInfo,
				Title:  "De assistent is uitgezet",
				Detail: "Zijn sessie had meer gereedschap dan mag. " + reason + " Zet hem pas weer aan als dit is uitgezocht.",
			})
			if cardErr != nil {
				slog.Default().Warn("assistant: could not put the stop card", "error", cardErr)
			}
			if _, killErr := s.sessionsSvc().Kill(ctx, id); killErr != nil {
				slog.Default().Warn("assistant: could not end the session", "error", killErr)
			}
		}
	} else {
		s.mu.Unlock()
	}
	if err != nil {
		slog.Default().Error("assistant: could not switch off after a toolset violation", "error", err)
	}
}
