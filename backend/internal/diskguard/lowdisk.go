package diskguard

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// gib is a gibibyte.
const gib = int64(1) << 30

// LowDisk refuses a new worktree while the disk holding it is nearly full.
type LowDisk struct {
	// Path is where worktrees are created; it need not exist yet.
	Path      string
	MinFreeGB func(context.Context) (int, error)
	// Notify tells the user about a refusal; it de-duplicates on its own.
	Notify func(ctx context.Context, project domain.ProjectID, detail string)
	// Free is a seam for tests; nil reads the real volume.
	Free   func(path string) (uint64, error)
	Logger *slog.Logger
}

// Check returns ports.ErrLowDiskSpace when free space is under the minimum. A
// minimum or free space that cannot be read does not block work.
func (g *LowDisk) Check(ctx context.Context, project domain.ProjectID) error {
	minGB, err := g.MinFreeGB(ctx)
	if err != nil {
		g.warn("low disk check: setting unavailable", err)
		return nil
	}
	if minGB <= 0 {
		return nil
	}
	free := g.Free
	if free == nil {
		free = freeBytes
	}
	available, err := free(existingDir(g.Path))
	if err != nil {
		g.warn("low disk check: free space unknown", err)
		return nil
	}
	if available >= uint64(minGB)*uint64(gib) {
		return nil
	}
	detail := fmt.Sprintf("Only %.1f GB is free and new worktrees need %d GB. Free up space or lower the minimum in Settings, General, Storage. Running sessions continue.",
		float64(available)/float64(gib), minGB)
	if g.Notify != nil {
		g.Notify(ctx, project, detail)
	}
	return &ports.LowDiskError{Detail: detail}
}

func (g *LowDisk) warn(message string, err error) {
	if g.Logger != nil {
		g.Logger.Warn(message, "path", g.Path, "error", err)
	}
}

// existingDir is path or its nearest ancestor that exists.
func existingDir(path string) string {
	for {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			return path
		}
		parent := filepath.Dir(path)
		if parent == path {
			return path
		}
		path = parent
	}
}
