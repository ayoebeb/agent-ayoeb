package gitworktree

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A refusal stops a new worktree before git creates anything, and does not
// stop reusing or restoring one that an existing session already has.
func TestBeforeCreateRefusesOnlyNewWorktrees(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	refuse := false
	ws, err := New(Options{
		Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo},
		BeforeCreate: func(_ context.Context, project domain.ProjectID) error {
			if project != "proj" {
				t.Fatalf("project = %q", project)
			}
			if refuse {
				return &ports.LowDiskError{Detail: "full"}
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	existing := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "old", Branch: "feature/old"}
	if _, err := ws.Create(ctx, existing); err != nil {
		t.Fatalf("create: %v", err)
	}

	refuse = true
	_, err = ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "new", Branch: "feature/new"})
	if !errors.Is(err, ports.ErrLowDiskSpace) {
		t.Fatalf("err = %v, want low disk", err)
	}
	if _, err := os.Stat(filepath.Join(tmp, "managed", "proj", "new")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("refused worktree stat = %v", err)
	}
	if _, err := ws.Create(ctx, existing); err != nil {
		t.Fatalf("reuse of an existing worktree: %v", err)
	}
	if _, err := ws.Restore(ctx, existing); err != nil {
		t.Fatalf("restore: %v", err)
	}
}
