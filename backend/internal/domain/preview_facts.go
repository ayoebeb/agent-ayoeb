package domain

// PreviewSessionFacts is the narrow read the preview poller makes of a live
// worker session: the four facts it needs, not the whole session row.
type PreviewSessionFacts struct {
	ID              SessionID
	WorkspacePath   string
	PreviewURL      string
	PreviewRevision int64
}
