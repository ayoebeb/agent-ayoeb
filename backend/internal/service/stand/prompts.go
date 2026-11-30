package stand

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// A terminal agent reports every prompt it is given, and a prompt the user
// submitted closes whatever its orchestrator is asking. An answer typed from the
// Stand answers only the question its card carried, so the service remembers
// what it typed and claims that submission for itself.
const (
	// promptWindow is how long a typed answer is recognised. A hook can arrive
	// late, for example after a busy agent finishes its turn.
	promptWindow = 10 * time.Minute
	// textlessPromptWindow is the same for an agent whose hook does not report
	// the prompt's text, so only recency can tie it to the answer.
	textlessPromptWindow = time.Minute
)

type typedAnswer struct {
	session domain.SessionID
	message string
	// questionID is the question this answer resolves; empty when its card
	// carried none.
	questionID string
	answer     string
	at         time.Time
}

func (s *Service) expectPrompt(typed typedAnswer) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.typed = append(slices.DeleteFunc(s.typed, func(t typedAnswer) bool {
		return typed.at.Sub(t.at) >= promptWindow
	}), typed)
}

// forgetPrompt drops an answer that never reached the agent.
func (s *Service) forgetPrompt(typed typedAnswer) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i := slices.Index(s.typed, typed); i >= 0 {
		s.typed = slices.Delete(s.typed, i, i+1)
	}
}

// ClaimPrompt reports whether a submitted prompt is an answer the Stand typed.
// settle then resolves the question that answer was for, if it is still open;
// the caller must not close the session's wait itself. It does not block.
func (s *Service) ClaimPrompt(session domain.SessionID, prompt string) (settle func(context.Context), ok bool) {
	if s == nil {
		return nil, false
	}
	now := s.clock()
	submitted := oneLine(prompt)
	s.mu.Lock()
	i := slices.IndexFunc(s.typed, func(t typedAnswer) bool {
		if t.session != session || now.Sub(t.at) >= promptWindow {
			return false
		}
		if submitted == "" {
			return now.Sub(t.at) < textlessPromptWindow
		}
		// Some agents put their own preamble before the message.
		want := oneLine(t.message)
		return submitted == want || strings.HasSuffix(submitted, ": "+want)
	})
	if i < 0 {
		s.mu.Unlock()
		return nil, false
	}
	typed := s.typed[i]
	s.typed = slices.Delete(s.typed, i, i+1)
	replies := s.replies
	s.mu.Unlock()
	return func(ctx context.Context) {
		if typed.questionID != "" && replies != nil {
			replies.AnswerQuestion(ctx, typed.session, typed.questionID, typed.answer)
		}
	}, true
}

// oneLine compares prompts without regard to how a terminal broke their lines.
func oneLine(text string) string { return strings.Join(strings.Fields(text), " ") }
