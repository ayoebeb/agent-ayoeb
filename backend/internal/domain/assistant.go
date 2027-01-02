package domain

import "time"

// The personal assistant is one lasting chat per installation. It belongs to no
// project: its cards sit on the Stand under a reserved project id, and the chat
// is a standalone session. The owner turns it on; it prepares, the owner decides.

const (
	// AssistantProjectID holds the assistant's own Stand cards. It is not a row
	// of the projects table.
	AssistantProjectID ProjectID = "__assistant__"
	// AssistantDisplayName is the name of its chat and of its Stand cards.
	AssistantDisplayName = "Assistent"
	// DefaultAssistantModel is a mid-size model on purpose: the assistant runs
	// often and briefly, so the largest model is never the default.
	DefaultAssistantModel = "claude-sonnet-5-5"
	// DefaultAssistantDailyRunCap is how many runs of the model it may start on
	// its own in one local day (events and schedule). The owner's own messages
	// are never counted against it.
	DefaultAssistantDailyRunCap = 12
	// MaxAssistantDailyRunCap keeps a mistyped cap from being no cap at all.
	MaxAssistantDailyRunCap = 100
)

// AssistantSettings is the one settings row of the assistant.
type AssistantSettings struct {
	// Enabled is off until the owner turns it on. Off stops everything at once.
	Enabled bool
	// MemoryFolder is the folder of the owner's own notes that the assistant may
	// read (never write). Empty by default; AO never invents a path.
	MemoryFolder string
	Model        string
	// Effort is the model's reasoning level; empty is the provider default.
	Effort      string
	DailyRunCap int
	// SessionID is the assistant's chat, empty until it was first started.
	SessionID SessionID
	UpdatedAt time.Time
}

// AssistantNote is one short line the assistant remembers. The owner can read
// and delete every one.
type AssistantNote struct {
	ID        string
	Text      string
	Source    string
	CreatedAt time.Time
}

// AssistantHandoff is a task the assistant asked to hand to a project's
// orchestrator. Task is fixed when the card is made and belongs to one version
// of the card; only a yes on that version sends it, once.
type AssistantHandoff struct {
	CardID       string
	CardRevision string
	ProjectID    ProjectID
	Task         string
	YesLabel     string
	CreatedAt    time.Time
	SentAt       time.Time
}

// Sent reports whether the handoff was delivered.
func (h AssistantHandoff) Sent() bool { return !h.SentAt.IsZero() }
