package mail

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// answersCardID is the one card that carries the answers no phone could be told
// about. It is the same card each time: it is updated, not added to.
const answersCardID = "mail-answers"

// maxAnswerLines is how many lines of names the card shows.
const maxAnswerLines = 5

// answersAction is what the card asks of the owner. It is fixed text: the subject
// and the text of a mail are outside text and never go on a card.
const answersAction = "Open je mail om te antwoorden."

// replyDelivered is called once the notification engine knows whether a phone got
// the notice. With a working phone the push is all there is. Without one (not set
// up, off, or the delivery failed for good) the owner would see nothing, so one
// info card on the Stand says who answered. The log says which of the two
// happened, and never a name or a subject.
func (s *Service) replyDelivered(ctx context.Context, delivered bool, ans domain.MailAnswer) {
	if delivered {
		s.log.Info("mail: reply notice", "via", "phone")
		return
	}
	s.log.Info("mail: reply notice", "via", "card")
	if s.cards == nil {
		return
	}
	s.cardMu.Lock()
	defer s.cardMu.Unlock()
	// The owner may have answered while the notice waited: then it is not news any more.
	if at, followed, err := s.store.MailThreadSent(ctx, ans.AccountID, ans.ThreadID); err == nil && followed && !at.IsZero() && !ans.At.After(at) {
		return
	}
	if !s.cards.Open(ctx, answersCardID) {
		// The owner closed the card: what it held is dealt with, a new answer starts again.
		if err := s.store.ClearMailAnswers(ctx); err != nil {
			s.log.Warn("mail: clear the answers", "err", err)
		}
	}
	if err := s.store.AddMailAnswer(ctx, ans); err != nil {
		s.log.Warn("mail: keep an answer", "err", err)
		return
	}
	s.putAnswersCard(ctx)
}

// ownerAnswered takes the answers in a thread off the card once the owner has
// written in it, and removes the card when nobody is left.
func (s *Service) ownerAnswered(ctx context.Context, account, thread string, at time.Time) {
	if s.cards == nil {
		return
	}
	s.cardMu.Lock()
	defer s.cardMu.Unlock()
	n, err := s.store.DeleteMailAnswers(ctx, account, thread, at)
	if err != nil || n == 0 {
		return
	}
	if !s.cards.Open(ctx, answersCardID) {
		_ = s.store.ClearMailAnswers(ctx)
		return
	}
	s.putAnswersCard(ctx)
}

// refreshAnswersCard rebuilds the card after answers went away, if it is still there.
func (s *Service) refreshAnswersCard(ctx context.Context) {
	if s.cards == nil {
		return
	}
	s.cardMu.Lock()
	defer s.cardMu.Unlock()
	if s.cards.Open(ctx, answersCardID) {
		s.putAnswersCard(ctx)
	}
}

// putAnswersCard builds the card from what is stored, so a restart loses nothing.
func (s *Service) putAnswersCard(ctx context.Context) {
	list, err := s.store.ListMailAnswers(ctx)
	if err != nil {
		s.log.Warn("mail: list the answers", "err", err)
		return
	}
	if len(list) == 0 {
		s.cards.Remove(ctx, answersCardID)
		return
	}
	accounts, _ := s.store.ListMailAccounts(ctx)
	emails := map[string]string{}
	for _, a := range accounts {
		emails[a.ID] = a.Email
	}
	title, detail := answersCard(list, emails, len(accounts) > 1)
	s.cards.Put(ctx, answersCardID, title, detail)
}

// answersCard words the card: a count, the names on at most five lines (with the
// mailbox when there is more than one), and what to do.
func answersCard(list []domain.MailAnswer, emails map[string]string, moreMailboxes bool) (title, detail string) {
	n := len(list)
	if n == 1 {
		title = NoticeText(list[0].Who, list[0].Who != "")
	} else {
		title = fmt.Sprintf("%d antwoorden op je mail", n)
	}
	var lines []string
	for _, a := range list {
		var parts []string
		if a.Who != "" {
			parts = append(parts, a.Who)
		}
		if moreMailboxes && emails[a.AccountID] != "" {
			parts = append(parts, "("+emails[a.AccountID]+")")
		}
		if len(parts) > 0 {
			lines = append(lines, strings.Join(parts, " "))
		}
	}
	if len(lines) > maxAnswerLines {
		rest := len(lines) - (maxAnswerLines - 1)
		lines = append(lines[:maxAnswerLines-1:maxAnswerLines-1], fmt.Sprintf("en nog %d anderen", rest))
	}
	lines = append(lines, answersAction)
	return title, strings.Join(lines, "\n")
}
