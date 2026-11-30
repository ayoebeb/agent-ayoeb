package domain

import "time"

// The Stand screen shows what waits on the owner and what runs or waits on
// someone else. An orchestrator states the items it knows (StandItem, stored);
// the facts AO already has (live workers, reviews, pull requests, usage-limit
// pauses, Autopilot parked items) are derived when the screen is read
// (StandAutoItem, never stored).

// StandGroup says who an item waits on.
type StandGroup string

// The two groups of the Stand screen.
const (
	// StandGroupYou waits on the owner.
	StandGroupYou StandGroup = "you"
	// StandGroupOthers runs, or waits on someone else.
	StandGroupOthers StandGroup = "others"
)

// Valid reports whether g is a known group.
func (g StandGroup) Valid() bool { return g == StandGroupYou || g == StandGroupOthers }

// StandWaitingItemID is the id of the card `ao notify-user --waiting` creates.
// `ao stand set` may not use it.
const StandWaitingItemID = "waiting"

// StandOption is one answer the owner can pick with a button.
type StandOption struct {
	Label       string `json:"label"`
	Recommended bool   `json:"recommended,omitempty"`
}

// StandItem is one item an orchestrator put on the Stand. ID is unique per
// project, so a replacement orchestrator can update or remove it.
type StandItem struct {
	ProjectID ProjectID
	ID        string
	// SessionID is the orchestrator that last set the item.
	SessionID SessionID
	Group     StandGroup
	Title     string
	Detail    string
	Who       string
	// Link is an http(s) or ao:// address, or empty.
	Link    string
	Options []StandOption
	// Command is text the owner can copy; AO never runs it.
	Command string
	// Confirm asks for a second step before an answer button sends.
	Confirm bool
	// Answer is what the owner answered; empty while unanswered.
	Answer     string
	AnsweredAt time.Time
	CreatedAt  time.Time
	UpdatedAt  time.Time
	// Revision names this version of the item. Every replacement gets a new one,
	// and an answer names the version it answers.
	Revision string
	// AskedBy is the orchestrator whose open notify-user question this item is
	// the card of; empty otherwise. AskedID names that one question, so an
	// answer never resolves a later one, and AskedQuestion is its text.
	AskedBy       SessionID
	AskedID       string
	AskedQuestion string
	// Unconfirmed marks a claimed answer the send path has not accepted: it is
	// being sent, or may or may not have arrived. Such a card is not closed.
	Unconfirmed bool
}

// Answered reports whether the owner answered the item since it was last set.
func (i StandItem) Answered() bool { return !i.AnsweredAt.IsZero() }

// StandAutoKind names the fact an automatic item is derived from.
type StandAutoKind string

// The facts AO shows on the Stand without anyone typing them.
const (
	// StandAutoWorker is a live worker, with its pull request and review.
	StandAutoWorker StandAutoKind = "worker"
	// StandAutoOrchestratorInput is an orchestrator waiting on an approval or
	// an input request in its own session.
	StandAutoOrchestratorInput StandAutoKind = "orchestrator_input"
	// StandAutoUsagePrompt is an open switch-or-wait question about an account
	// usage limit.
	StandAutoUsagePrompt StandAutoKind = "usage_prompt"
	// StandAutoParked is an item Autopilot parked for the owner.
	StandAutoParked StandAutoKind = "autopilot_parked"
)

// StandReviewState is the state of AO's own reviewer on a worker.
type StandReviewState string

// Reviewer states the Stand shows; empty means no reviewer is busy.
const (
	StandReviewRunning StandReviewState = "running"
	// StandReviewPaused is a pass stopped on a usage limit.
	StandReviewPaused StandReviewState = "paused"
)

// StandPR is the open pull request of a worker.
type StandPR struct {
	Number int
	URL    string
	Draft  bool
	CI     CIState
	Review ReviewDecision
}

// StandAutoItem is one derived fact. It is structured, not a sentence, so every
// client words it in the owner's language.
type StandAutoItem struct {
	Kind      StandAutoKind
	Group     StandGroup
	ProjectID ProjectID
	// SessionID is empty for a usage prompt, which belongs to an account.
	SessionID SessionID
	// Key tells two items of one kind apart.
	Key string
	// Title is the worker's name, the parked item, or the limit window.
	Title string
	// Detail is the reason of a parked item.
	Detail string
	// Who is the agent doing the work.
	Who    string
	Status SessionStatus
	PR     *StandPR
	Review StandReviewState
	// ResumesAt is when a usage limit ends, when the provider said.
	ResumesAt *time.Time
	Since     time.Time
}
