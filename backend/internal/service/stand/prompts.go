package stand

import (
	"context"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// A terminal agent reports every prompt it is given, and a prompt the user
// submitted closes whatever its orchestrator is asking. An answer typed from the
// Stand answers only the question its card carried, so the service remembers
// what it typed and claims that submission for itself.
//
// The reported text is the only evidence that a prompt is that answer. A report
// without text, or with other text, is the user's own and is left alone.

// promptWindow is how long a typed answer is recognised. A hook can arrive late,
// for example after a busy agent finishes its turn.
const promptWindow = 10 * time.Minute

// preambleMarker ends the preamble some agents put in front of a message.
const preambleMarker = "USER MESSAGE: "

type typedAnswer struct {
	session domain.SessionID
	// project, item and revision name the claimed card.
	project        domain.ProjectID
	item, revision string
	message        string
	answer         string
	// questionID is the question this answer resolves; empty when its card
	// carried none.
	questionID string
	at         time.Time
	// observed records that the agent reported the message, so it arrived.
	observed bool
}

func (s *Service) expectPrompt(typed *typedAnswer) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.typed = append(slices.DeleteFunc(s.typed, func(t *typedAnswer) bool {
		return typed.at.Sub(t.at) >= promptWindow
	}), typed)
}

// forgetPrompt drops an answer that never reached the agent.
func (s *Service) forgetPrompt(typed *typedAnswer) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.typed = slices.DeleteFunc(s.typed, func(t *typedAnswer) bool { return t == typed })
}

func (s *Service) arrived(typed *typedAnswer) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return typed.observed
}

// ClaimPrompt reports whether a submitted prompt is an answer the Stand typed.
// settle then records that the answer arrived and resolves the question it was
// for, if that is still open; the caller must not close the session's wait
// itself. ClaimPrompt does not block.
func (s *Service) ClaimPrompt(session domain.SessionID, prompt string) (settle func(context.Context), ok bool) {
	if s == nil {
		return nil, false
	}
	submitted := oneLine(prompt)
	if submitted == "" {
		return nil, false
	}
	now := s.clock()
	s.mu.Lock()
	i := slices.IndexFunc(s.typed, func(t *typedAnswer) bool {
		if t.session != session || now.Sub(t.at) >= promptWindow {
			return false
		}
		want := oneLine(t.message)
		return submitted == want || strings.HasSuffix(submitted, preambleMarker+want)
	})
	if i < 0 {
		s.mu.Unlock()
		return nil, false
	}
	typed := s.typed[i]
	typed.observed = true
	s.typed = slices.Delete(s.typed, i, i+1)
	replies := s.replies
	s.mu.Unlock()
	return func(ctx context.Context) {
		// Ordered after a send that is still recording its outcome, so that a
		// delivery marked unconfirmed meanwhile is confirmed here.
		s.delivery.Lock()
		err := s.store.ConfirmStandItem(ctx, typed.project, typed.item, typed.revision, typed.answer)
		s.delivery.Unlock()
		if err != nil {
			slog.Default().Warn("stand: confirm delivered answer", "project", typed.project, "item", typed.item, "err", err)
		}
		if typed.questionID != "" && replies != nil {
			replies.AnswerQuestion(ctx, typed.session, typed.questionID, typed.answer)
		}
	}, true
}

// oneLine compares prompts without regard to how a terminal broke their lines.
func oneLine(text string) string { return strings.Join(strings.Fields(text), " ") }
