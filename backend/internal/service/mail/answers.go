package mail

import (
	"context"
	"fmt"
	"strings"
)

// answersCardID is the one card that carries the answers no phone could be told
// about. It is the same card each time: it is updated, not added to.
const answersCardID = "mail-answers"

// maxAnswerLines is how many lines the card shows.
const maxAnswerLines = 5

// replyDelivered is called once the notification engine knows whether a phone got
// the notice. With a working phone the push is all there is. Without one (not set
// up, off, or the delivery failed for good) the owner would see nothing, so one
// info card on the Stand says who answered. The log says which of the two
// happened, and never a name or a subject.
func (s *Service) replyDelivered(ctx context.Context, delivered bool, who string) {
	if delivered {
		s.log.Info("mail: reply notice", "via", "phone")
		return
	}
	s.log.Info("mail: reply notice", "via", "card")
	if s.cards == nil {
		return
	}
	s.mu.Lock()
	if len(s.answers) > 0 && !s.cards.Open(ctx, answersCardID) {
		s.answers = nil // the owner closed the card: a new answer starts a new one
	}
	s.answers = append(s.answers, who)
	title, detail := answersCard(s.answers)
	s.mu.Unlock()
	s.cards.Put(ctx, answersCardID, title, detail)
}

// answersCard words the card: a count, and the names on at most five lines.
func answersCard(who []string) (title, detail string) {
	n := len(who)
	if n == 1 {
		title = NoticeText(who[0], who[0] != "")
	} else {
		title = fmt.Sprintf("%d antwoorden op je mail", n)
	}
	var names []string
	for _, w := range who {
		if w != "" {
			names = append(names, w)
		}
	}
	if len(names) > maxAnswerLines {
		rest := len(names) - (maxAnswerLines - 1)
		names = append(names[:maxAnswerLines-1:maxAnswerLines-1], fmt.Sprintf("en nog %d anderen", rest))
	}
	return title, strings.Join(names, "\n")
}
