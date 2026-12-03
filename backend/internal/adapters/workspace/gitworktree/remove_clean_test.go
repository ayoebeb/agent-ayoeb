package gitworktree

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// RemoveClean has its own guards, whatever its caller checked before.
func TestRemoveCleanRemovesOnlyACleanBranchWorktree(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repo, managed := filepath.Join(root, "repo"), filepath.Join(root, "managed")
	git := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=a", "-c", "user.email=a@example.invalid"}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	if err := os.MkdirAll(repo, 0o750); err != nil {
		t.Fatal(err)
	}
	git(repo, "init", "--initial-branch=main")
	git(repo, "commit", "--allow-empty", "-m", "start")
	// Must not hide a new file from the check.
	git(repo, "config", "status.showUntrackedFiles", "no")
	workspace, err := New(Options{ManagedRoot: managed, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	add := func(name string) ports.WorkspaceInfo {
		path := filepath.Join(workspace.managedRoot, "proj", name)
		git(repo, "worktree", "add", "-b", "ao/"+name, path)
		return ports.WorkspaceInfo{Path: path, ProjectID: "proj", RepoPath: repo}
	}
	write := func(path string) {
		if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ctx := context.Background()
	kept := func(info ports.WorkspaceInfo, want error) {
		t.Helper()
		err := workspace.RemoveClean(ctx, info)
		if err == nil || (want != nil && !errors.Is(err, want)) {
			t.Fatalf("%s: %v, want %v", info.Path, err, want)
		}
		if _, err := os.Lstat(filepath.Join(info.Path, ".git")); err != nil {
			t.Fatalf("%s was not left in place: %v", info.Path, err)
		}
		git(info.Path, "status", "--porcelain")
	}

	untracked := add("untracked")
	write(filepath.Join(untracked.Path, "new.txt"))
	kept(untracked, ports.ErrWorkspaceDirty)

	detached := add("detached")
	git(detached.Path, "checkout", "--detach")
	kept(detached, nil)

	locked := add("locked")
	git(repo, "worktree", "lock", locked.Path)
	kept(locked, ports.ErrWorkspaceLocked)

	stray := ports.WorkspaceInfo{Path: filepath.Join(workspace.managedRoot, "proj", "stray"), ProjectID: "proj", RepoPath: repo}
	if err := os.MkdirAll(stray.Path, 0o750); err != nil {
		t.Fatal(err)
	}
	write(filepath.Join(stray.Path, "work.txt"))
	if err := workspace.RemoveClean(ctx, stray); err == nil {
		t.Fatal("removed a folder git does not list")
	}
	if err := workspace.RemoveClean(ctx, ports.WorkspaceInfo{Path: repo, ProjectID: "proj", RepoPath: repo}); err == nil {
		t.Fatal("removed a path outside the managed root")
	}

	clean := add("clean")
	if err := workspace.RemoveClean(ctx, clean); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(clean.Path); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("still there: %v", err)
	}
	git(repo, "rev-parse", "--verify", "refs/heads/ao/clean")
}
