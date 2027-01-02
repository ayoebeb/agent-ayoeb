package mail

import (
	"fmt"
	"net/mail"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Gmail's own labels that decide what a mail is.
const (
	labelSent       = "SENT"
	labelDraft      = "DRAFT"
	labelSpam       = "SPAM"
	labelTrash      = "TRASH"
	labelUpdates    = "CATEGORY_UPDATES"
	labelPromotions = "CATEGORY_PROMOTIONS"
	labelSocial     = "CATEGORY_SOCIAL"
	labelForums     = "CATEGORY_FORUMS"
)

func has(labels []string, want string) bool {
	for _, l := range labels {
		if l == want {
			return true
		}
	}
	return false
}

// Kind is what Ayo does with a mail that arrived.
type Kind int

// The things a mail can be.
const (
	// Ignore: not looked at further (spam, trash, drafts, the owner's own mail,
	// promotions, social, forums and bulk mail outside a thread the owner started).
	Ignore Kind = iota
	// Reply: a message in a thread the owner started. It counts whatever its
	// category, and gives the calm notice.
	Reply
	// Updates: invoices, orders, deliveries. Kept as sender and subject for the
	// morning card, no notice, no model.
	Updates
	// Other: mail from a person or service that is not one of the above. Nothing is
	// done with it here; a later step may let the assistant look at it.
	Other
)

// Classify decides what to do with an added mail from its labels alone (no body
// is ever read) and whether it is in a thread the owner started. The owner's own
// mail (label SENT, also when written on another device) is never a reply.
func Classify(labels []string, inStartedThread bool) Kind {
	switch {
	case has(labels, labelSpam), has(labels, labelTrash), has(labels, labelDraft), has(labels, labelSent):
		return Ignore
	case inStartedThread:
		return Reply
	case has(labels, labelPromotions), has(labels, labelSocial), has(labels, labelForums):
		return Ignore
	case has(labels, labelUpdates):
		return Updates
	default:
		return Other
	}
}

// address returns the bare address of a From header, lowercased.
func address(from string) string {
	a, err := mail.ParseAddress(from)
	if err != nil {
		return strings.ToLower(strings.TrimSpace(from))
	}
	return strings.ToLower(a.Address)
}

// SenderName is how the sender is shown in a notice: their name, or the part of
// the address before the @. It is text from outside, so it is cleaned and short.
func SenderName(from string) string {
	a, err := mail.ParseAddress(from)
	if err != nil {
		return cleanText(from, 40)
	}
	if name := cleanText(a.Name, 40); name != "" {
		return name
	}
	local, _, _ := strings.Cut(a.Address, "@")
	return cleanText(local, 40)
}

// cleanText collapses whitespace, drops control characters and cuts to limit runes.
func cleanText(s string, limit int) string {
	var b strings.Builder
	for _, r := range s {
		if unicode.IsControl(r) || r == '\u200b' || r == '\u202e' {
			r = ' '
		}
		b.WriteRune(r)
	}
	out := strings.Join(strings.Fields(b.String()), " ")
	if utf8.RuneCountInString(out) > limit {
		out = string([]rune(out)[:limit-1]) + "…"
	}
	return out
}

// NoticeText words the one calm notice for a reply. The subject and the text of the
// mail are never in it: a bank or an authority gives the sender and nothing else.
func NoticeText(sender string, showSender bool) string {
	if showSender && sender != "" {
		return fmt.Sprintf("%s heeft gereageerd op je mail", sender)
	}
	return "Er is gereageerd op een mail van jou"
}
