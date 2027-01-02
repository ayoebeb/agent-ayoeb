package domain

import (
	"strings"
	"time"
)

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

// StandCategory says what an item asks of the owner; the Stand screen lists one
// section per category.
type StandCategory string

// The categories of an item that waits on the owner.
const (
	StandCategoryDecide StandCategory = "decide"
	StandCategoryTest   StandCategory = "test"
	StandCategoryDo     StandCategory = "do"
	StandCategoryLater  StandCategory = "later"
	StandCategoryInfo   StandCategory = "info"
)

// Valid reports whether c is a known category. The empty category is not one.
func (c StandCategory) Valid() bool {
	switch c {
	case StandCategoryDecide, StandCategoryTest, StandCategoryDo, StandCategoryLater, StandCategoryInfo:
		return true
	}
	return false
}

// StandQuestionIDPrefix starts the id of the card of `ao notify-user --waiting`.
// An orchestrator has one such card of its own; ao stand set cannot use these ids.
const StandQuestionIDPrefix = "waiting."

// StandQuestionID is the id of the orchestrator's question card.
func StandQuestionID(orchestrator SessionID) string {
	return StandQuestionIDPrefix + string(orchestrator)
}

// IsStandQuestionID reports whether the id names a question card.
func IsStandQuestionID(id string) bool { return strings.HasPrefix(id, StandQuestionIDPrefix) }

// StandOption is one answer the owner can pick with a button.
type StandOption struct {
	Label       string `json:"label"`
	Recommended bool   `json:"recommended,omitempty"`
	// OpenProject and OpenItem, when set, make the option open that card instead of
	// answering. Only the app's own cards (the morning card) carry them.
	OpenProject ProjectID `json:"openProject,omitempty"`
	OpenItem    string    `json:"openItem,omitempty"`
	// Deck makes the option start the swipe deck ("Doorlopen") instead of answering.
	Deck bool `json:"deck,omitempty"`
}

// Opens reports whether choosing the option opens another card or the deck, which
// sends no answer.
func (o StandOption) Opens() bool { return o.Deck || o.OpenItem != "" }

// StandItem is one item an orchestrator put on the Stand. ID is unique per
// project, so a replacement orchestrator can update or remove it.
type StandItem struct {
	ProjectID ProjectID
	ID        string
	// SessionID is the orchestrator that last set the item.
	SessionID SessionID
	// SourceSessionID is the session that wrote this version of the item, and
	// SourceTurnID the chat turn that was running then: where the item is
	// explained. UpdatedAt is the time of that write. SessionID can move to a
	// replacement orchestrator; the source stays. The turn is empty for a
	// terminal session, and both are empty for an item older than this.
	SourceSessionID SessionID
	SourceTurnID    string
	Group           StandGroup
	Title           string
	Detail          string
	Who             string
	// Link is an http(s) or ao:// address, or empty.
	Link    string
	Options []StandOption
	// Command is text the owner can copy; AO never runs it.
	Command string
	// Confirm asks for a second step before an answer button sends.
	Confirm bool
	// Category is empty for an item set without one; clients then derive it.
	Category StandCategory
	// Due is the day (YYYY-MM-DD) an item set aside comes back, or empty.
	Due string
	// Answer is what the owner answered; empty while unanswered.
	Answer     string
	AnsweredAt time.Time
	CreatedAt  time.Time
	UpdatedAt  time.Time
	// KeptAt is when the user last said this version is still needed, or zero.
	KeptAt time.Time
	// Revision names this version of the item. Every replacement gets a new one,
	// and an answer names the version it answers.
	Revision string
	// Unconfirmed marks an answer whose send did not return successfully: it is
	// being sent, or may or may not have arrived. Such a card is not closed.
	Unconfirmed bool
}

// Answered reports whether the owner answered the item since it was last set.
func (i StandItem) Answered() bool { return !i.AnsweredAt.IsZero() }

// StillWaits reports whether the item still needs the owner: unanswered, or
// answered without knowing that the answer arrived.
func (i StandItem) StillWaits() bool { return !i.Answered() || i.Unconfirmed }

// EffectiveCategory is the section an item belongs in, as every client reads it.
// An item set without a category is read from what it offers: a question or
// choices are a decision, a command is something to do, anything else is
// information. It mirrors standCategory in frontend/src/renderer/lib/stand-model.ts.
func (i StandItem) EffectiveCategory() StandCategory {
	if i.Category.Valid() {
		return i.Category
	}
	if IsStandQuestionID(i.ID) || len(i.Options) > 0 {
		return StandCategoryDecide
	}
	if i.Command != "" {
		return StandCategoryDo
	}
	return StandCategoryInfo
}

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
	// StandAutoAutonomous is an open Autonomous (Autopilot) run on a session: Key is
	// the run id, Title its task, Detail "round/limit", "paused" or "parked".
	StandAutoAutonomous StandAutoKind = "autonomous"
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
