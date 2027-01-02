package domain

import "time"

// MailAccountStatus says whether a connected mailbox can be read.
type MailAccountStatus string

// The states of a connected mailbox.
const (
	MailAccountOK MailAccountStatus = "ok"
	// MailAccountNeedsSignIn means Google no longer accepts the stored sign-in
	// (revoked, expired, password changed). It is not read until the owner signs in again.
	MailAccountNeedsSignIn MailAccountStatus = "needs_signin"
)

// MailSettings is what the owner filled in once: their own Google project's client,
// and how a notice is worded. The secret is stored sealed (encrypted for this
// user on this machine) and never leaves the daemon.
type MailSettings struct {
	ClientID           string
	ClientSecretSealed []byte
	// NotifySender puts the sender's name in the notice for a reply. Default on.
	NotifySender bool
	// UnderstandMail lets the assistant look at the sender, the subject and the first
	// lines of a mail (they go to Claude). Default off. Codes and bank mail never do.
	UnderstandMail bool
	UpdatedAt      time.Time
}

// MailAccount is one connected mailbox. The sign-in (refresh token) is sealed.
type MailAccount struct {
	ID            string
	Email         string
	RefreshSealed []byte
	// HistoryID is where reading stopped in Google's change list.
	HistoryID  string
	Status     MailAccountStatus
	StatusNote string
	CreatedAt  time.Time
	CheckedAt  time.Time
}

// MailKept is a mail in the category Updates (invoices, orders, deliveries),
// kept as sender and subject for the morning card. Nothing more is stored.
type MailKept struct {
	AccountID  string
	MessageID  string
	Sender     string
	Subject    string
	ReceivedAt time.Time
}

// MailAnswer is an answer to a mail of the owner that no phone could be told about.
// It is shown on one card until the owner answers in that thread or closes the card.
// Who is the sender's name, or empty when the owner keeps names out of notices.
type MailAnswer struct {
	AccountID string
	MessageID string
	ThreadID  string
	Who       string
	At        time.Time
}

// MailSent is the owner's latest mail in a thread: from then on, mail in that
// thread is an answer.
type MailSent struct {
	ThreadID string
	At       time.Time
}

// MailCategory is what a mail asks of the owner. The list is fixed in code: the
// model may only pick one of these, and the Stand text is made from it.
type MailCategory string

// The categories a mail can get.
const (
	MailCategoryAsk      MailCategory = "ask"
	MailCategoryPay      MailCategory = "pay"
	MailCategoryDate     MailCategory = "date"
	MailCategoryDelivery MailCategory = "delivery"
	MailCategoryInfo     MailCategory = "info"
)

// MailUnderstood is a mail the assistant looked at. Snippet is filled only while it
// waits for the run and cleared after. Summary is the model's own line about the
// mail: it is never put on the Stand, only shown to the owner.
type MailUnderstood struct {
	AccountID  string
	MessageID  string
	Sender     string
	Subject    string
	Snippet    string
	ReceivedAt time.Time
	// Category is empty while the mail waits for a run.
	Category MailCategory
	Summary  string
}
