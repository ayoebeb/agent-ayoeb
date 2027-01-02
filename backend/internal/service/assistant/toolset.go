package assistant

import (
	"context"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"time"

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
		extra = append(extra, tool)
	}
	for _, server := range servers {
		if server == ServerName || server == auditServer {
			continue
		}
		extra = append(extra, "server "+server)
	}
	if len(extra) == 0 {
		return nil
	}
	sort.Strings(extra)
	if len(extra) > 8 {
		extra = append(extra[:8], fmt.Sprintf("en nog %d", len(extra)-8))
	}
	return toolsetError{found: strings.Join(extra, ", ")}
}

// toolsetError says, in plain Dutch, what a chat had that it may not have. The
// names come last.
type toolsetError struct{ found string }

func (e toolsetError) Error() string { return "Dit zat er te veel bij: " + e.found + "." }

// ToolsetReport is called with what a started session reports it can use. It is
// only called for a session that was launched with the closed toolset. What the
// session is comes from the record stored with it (the mark written when it was
// created), never from anything cached here, so a report that arrives before the
// assistant has stored the chat's id is still judged. Anything unexpected ends the
// session: an unmarked session that claims a closed toolset, a marked one that is
// not the assistant's chat, or any tool or server outside the list. Every new
// report starts from "not checked": the chat works only when its report passes.
func (s *Service) ToolsetReport(ctx context.Context, id domain.SessionID, tools, servers []string) {
	if v, _ := s.verified.Load().(domain.SessionID); v == id {
		s.verified.Store(domain.SessionID(""))
	}
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil || !ok {
		// Not known: nothing is allowed for it, and it never becomes checked.
		s.logf("assistant: cannot judge the tools of session %s: %v", id, err)
		return
	}
	if !rec.ClosedToolset {
		s.shutDown(ctx, id, "Een chat die niet voor de assistent is gemaakt, meldde zich met het gesloten gereedschap.")
		return
	}
	st, err := s.store.GetAssistantSettings(ctx)
	if err != nil {
		s.logf("assistant: cannot read the settings to judge session %s: %v", id, err)
		return
	}
	if !st.Enabled {
		s.endSession(ctx, id)
		return
	}
	if other, err := s.otherLiveChat(ctx, st, id); err != nil || other {
		s.endSession(ctx, id)
		return
	}
	if err := CheckToolset(tools, servers); err != nil {
		s.shutDown(ctx, id, err.Error())
		return
	}
	s.verified.Store(id)
}

// otherLiveChat says whether the settings name another live chat as the assistant's.
func (s *Service) otherLiveChat(ctx context.Context, st domain.AssistantSettings, id domain.SessionID) (bool, error) {
	if st.SessionID == "" || st.SessionID == id {
		return false, nil
	}
	rec, ok, err := s.store.GetSession(ctx, st.SessionID)
	if err != nil {
		return true, err
	}
	return ok && !rec.IsTerminated, nil
}

// shutDown switches the assistant off, ends the chat and explains why on the
// Stand, in plain words. What it remembers stays.
func (s *Service) shutDown(ctx context.Context, id domain.SessionID, reason string) {
	ctx = context.WithoutCancel(ctx)
	s.verified.Store(domain.SessionID(""))
	s.mu.Lock()
	st, err := s.store.GetAssistantSettings(ctx)
	if err == nil {
		st.Enabled = false
		// The next time it is switched on starts a new chat: this one is not trusted.
		st.SessionID = ""
		st.UpdatedAt = s.now()
		err = s.store.SaveAssistantSettings(ctx, st)
	}
	s.mu.Unlock()
	s.session.Store(domain.SessionID(""))
	if err != nil {
		slog.Default().Error("assistant: could not switch off after a toolset violation", "error", err)
	}
	// Switching off and ending the chat never wait on the card: it comes after them,
	// with a time limit, and a card that fails or hangs changes neither.
	s.endSession(ctx, id)
	if stand := s.standSvc(); stand != nil {
		cardCtx, cancel := context.WithTimeout(ctx, stopCardTimeout)
		defer cancel()
		// The app's own notice: the chat is gone by now, so no session owns it.
		if _, cardErr := stand.SetNotice(cardCtx, standsvc.SetInput{
			ID: "assistant-stopped", Title: "De assistent is uitgezet",
			Detail: "Zijn chat had meer gereedschap dan hij mag hebben, dus ik heb hem gestopt. Zet hem pas weer aan als dit is uitgezocht. " + reason,
		}); cardErr != nil {
			slog.Default().Warn("assistant: could not put the stop card", "error", cardErr)
		}
	}
}

// stopCardTimeout bounds how long the stop card may take.
var stopCardTimeout = 10 * time.Second
