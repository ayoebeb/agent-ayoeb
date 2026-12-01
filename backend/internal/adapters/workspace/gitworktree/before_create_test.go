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

// A refused restore leaves a folder that is not a registered worktree exactly
// where it was: the check comes before the folder is moved aside.
func TestRefusedRestoreLeavesAStrayFolderAtItsPath(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	refuse := true
	ws, err := New(Options{
		Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo},
		BeforeCreate: func(context.Context, domain.ProjectID) error {
			if refuse {
				return &ports.LowDiskError{Detail: "full"}
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	stray := filepath.Join(tmp, "managed", "proj", "saved")
	if err := os.MkdirAll(stray, 0o755); err != nil {
		t.Fatal(err)
	}
	notes := filepath.Join(stray, "notes.txt")
	if err := os.WriteFile(notes, []byte("keep me"), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "saved", Branch: "feature/saved", Path: stray}
	if _, err := ws.Restore(context.Background(), cfg); !errors.Is(err, ports.ErrLowDiskSpace) {
		t.Fatalf("err = %v, want low disk", err)
	}
	if raw, err := os.ReadFile(notes); err != nil || string(raw) != "keep me" {
		t.Fatalf("the files did not stay at their path: %q, %v", raw, err)
	}
	matches, _ := filepath.Glob(stray + "*")
	if len(matches) != 1 {
		t.Fatalf("a .stray sibling was made: %v", matches)
	}
}

// A request that already got its answer is not asked again: a clean
// orchestrator replacement asks before the old one is retired.
func TestAdmittedRequestIsNotAskedAboutDiskAgain(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	asks := 0
	ws, err := New(Options{
		Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo},
		BeforeCreate: func(context.Context, domain.ProjectID) error {
			asks++
			return &ports.LowDiskError{Detail: "full"}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "replacement", Branch: "feature/replacement"}
	if _, err := ws.Create(context.Background(), cfg); !errors.Is(err, ports.ErrLowDiskSpace) {
		t.Fatalf("an unadmitted request: err = %v, want low disk", err)
	}
	if _, err := ws.Create(ports.WithWorktreeAdmitted(context.Background()), cfg); err != nil {
		t.Fatalf("an admitted request was refused: %v", err)
	}
	if asks != 1 {
		t.Fatalf("asked %d times, want only for the unadmitted request", asks)
	}
}

// Restore makes one decision about disk space, before the stray folder is
// moved. A second question after the move could be answered differently (free
// space changes) and leave the files under .stray with the restore refused.
func TestRestoreAsksAboutDiskSpaceOnlyOnce(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	asks := 0
	ws, err := New(Options{
		Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo},
		BeforeCreate: func(context.Context, domain.ProjectID) error {
			asks++
			if asks > 1 { // the first answer is yes, any later one would be no
				return &ports.LowDiskError{Detail: "full"}
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	stray := filepath.Join(tmp, "managed", "proj", "saved")
	if err := os.MkdirAll(stray, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stray, "notes.txt"), []byte("keep me"), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "saved", Branch: "feature/saved", Path: stray}
	if _, err := ws.Restore(context.Background(), cfg); err != nil {
		t.Fatalf("restore: %v", err)
	}
	if asks != 1 {
		t.Fatalf("asked %d times, want once", asks)
	}
	matches, _ := filepath.Glob(stray + ".stray*")
	if len(matches) == 0 {
		t.Fatal("the stray folder was not kept next to the restored worktree")
	}
}

// A repository of a workspace project that is refused for low disk space was
// never touched, so rolling the attempt back leaves what was already at its path.
func TestRefusedWorkspaceProjectRepoIsNotRolledBack(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	root := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	child := setupOriginClone(t, git, filepath.Join(tmp, "child"))
	ws, err := New(Options{
		Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": root},
		BeforeCreate: func(context.Context, domain.ProjectID) error { return &ports.LowDiskError{Detail: "full"} },
	})
	if err != nil {
		t.Fatal(err)
	}
	cfg := ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "refused", Kind: domain.KindWorker,
		Branch: "ao/refused", FreshBranch: true, RootRepoPath: root, BaseBranch: "main",
		Repos: []ports.WorkspaceProjectRepoConfig{{Name: "api", RelativePath: "api", RepoPath: child, BaseBranch: "main"}},
	}
	// Where the first repository's worktree would go already has an empty folder.
	preexisting := filepath.Join(tmp, "managed", "proj", "refused")
	if err := os.MkdirAll(preexisting, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := ws.CreateWorkspaceProject(context.Background(), cfg); !errors.Is(err, ports.ErrLowDiskSpace) {
		t.Fatalf("err = %v, want low disk", err)
	}
	if _, err := os.Stat(preexisting); err != nil {
		t.Fatalf("the refused repository's folder was rolled back: %v", err)
	}
}

// A restore that has to check the worktree out again creates one like Create
// does, so the same refusal applies; one whose checkout is still there only
// reattaches and is never refused.
func TestBeforeCreateAlsoGuardsARestoreThatRecreatesTheWorktree(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	refuse := false
	ws, err := New(Options{
		Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo},
		BeforeCreate: func(context.Context, domain.ProjectID) error {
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
	cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "old", Branch: "feature/old"}
	info, err := ws.Create(ctx, cfg)
	if err != nil {
		t.Fatalf("create: %v", err)
	}

	refuse = true
	// The checkout is there: reattaching is allowed.
	if _, err := ws.Restore(ctx, cfg); err != nil {
		t.Fatalf("restore of an existing checkout: %v", err)
	}
	// Its directory is gone: restoring would create a new checkout.
	if err := os.RemoveAll(info.Path); err != nil {
		t.Fatal(err)
	}
	if _, err := ws.Restore(ctx, cfg); !errors.Is(err, ports.ErrLowDiskSpace) {
		t.Fatalf("err = %v, want low disk", err)
	}
	if _, err := os.Stat(info.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a refused restore still created the worktree: %v", err)
	}
	refuse = false
	if _, err := ws.Restore(ctx, cfg); err != nil {
		t.Fatalf("restore with room: %v", err)
	}
	if _, err := os.Stat(info.Path); err != nil {
		t.Fatalf("restored worktree: %v", err)
	}
}
