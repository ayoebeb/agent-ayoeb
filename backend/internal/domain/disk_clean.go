package domain

import "time"

// EndedSessionEvents is what a prune would take from the raw provider event
// archive of one ended session.
type EndedSessionEvents struct {
	SessionID SessionID
	EndedAt   time.Time
	// EndedStamp is terminated_at exactly as stored; a prune goes on only while the
	// session still carries it.
	EndedStamp string
	Rows       int64
	// Bytes are the payload bytes of those rows.
	Bytes int64
}

// DatabaseSpace is how much of the database file holds no data.
type DatabaseSpace struct {
	PageSize  int64
	FreePages int64
	// Incremental is set when free pages can be returned to the disk in small
	// steps (auto_vacuum = INCREMENTAL).
	Incremental bool
}
