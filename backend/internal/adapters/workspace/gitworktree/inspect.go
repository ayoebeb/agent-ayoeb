package gitworktree

import "context"

// WorktreeEntry is one line group of `git worktree list --porcelain`.
type WorktreeEntry struct {
	Path     string
	Branch   string
	Head     string
	Bare     bool
	Detached bool
	Locked   bool
	// Prunable marks a registration whose directory git no longer finds.
	Prunable bool
}

// ListWorktrees reads repo's registered worktrees, main checkout first. It
// changes nothing: unlike a Workspace from New, which sweeps leftover discards.
func ListWorktrees(ctx context.Context, repo string) ([]WorktreeEntry, error) {
	reader := &Workspace{binary: defaultGitBinary, run: runCommand}
	records, err := reader.listRecords(ctx, repo)
	if err != nil {
		return nil, err
	}
	entries := make([]WorktreeEntry, 0, len(records))
	for _, rec := range records {
		entries = append(entries, WorktreeEntry{
			Path: rec.Path, Branch: rec.Branch, Head: rec.Head,
			Bare: rec.Bare, Detached: rec.Detached, Locked: rec.Locked, Prunable: rec.Prunable,
		})
	}
	return entries, nil
}
