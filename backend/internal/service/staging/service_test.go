package staging

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
)

const (
	branch       = "ao/staging"
	orchBranch   = "ao/p-orchestrator"
	orchestrator = domain.SessionID("p-1")
)

type fakeBases struct {
	remote   string
	resolved *int
}

func (f fakeBases) ResolveDefaultBranch(context.Context, string, string) (ports.WorkspaceDefaultBranch, error) {
	if f.resolved != nil {
		*f.resolved++
	}
	return ports.WorkspaceDefaultBranch{Remote: f.remote, Branch: "main", BaseRef: "refs/heads/main"}, nil
}

func (fakeBases) FetchDefaultBranch(context.Context, string, ports.WorkspaceDefaultBranch) error {
	return nil
}

type fakeManaged struct {
	started []string
	status  previewserver.Status
}

func (f *fakeManaged) Start(_ context.Context, id domain.SessionID, workspace, configuration string, _ map[string]string) (previewserver.Status, error) {
	f.started = append(f.started, string(id)+" "+workspace+" "+configuration)
	f.status = previewserver.Status{SessionID: id, State: previewserver.StateReady, TargetKind: previewserver.TargetApp, URL: "http://127.0.0.1:4100", Configuration: configuration}
	return f.status, nil
}

func (f *fakeManaged) Stop(_ context.Context, id domain.SessionID) (previewserver.Status, error) {
	f.status = previewserver.Status{SessionID: id, State: previewserver.StateStopped}
	return f.status, nil
}

func (f *fakeManaged) Status(domain.SessionID) previewserver.Status { return f.status }

type fixture struct {
	t       *testing.T
	root    string
	main    string
	orch    string
	workers map[domain.SessionID]Worker
	managed *fakeManaged
	preview string
	remote  string
	// resolved counts default-branch resolutions that may contact the remote.
	resolved int
	// gitVersion, when set, replaces the installed Git's version string.
	gitVersion string
	// repos, when set, makes this a workspace project.
	repos []Repo
}

func run(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.com", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@example.com")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v: %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func commitFile(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	run(t, dir, "add", name)
	run(t, dir, "commit", "-m", name)
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	root := t.TempDir()
	f := &fixture{t: t, root: root, main: filepath.Join(root, "main"), orch: filepath.Join(root, "orch"), workers: map[domain.SessionID]Worker{}, managed: &fakeManaged{}}
	if err := os.MkdirAll(f.main, 0o750); err != nil {
		t.Fatal(err)
	}
	run(t, f.main, "init", "-b", "main")
	run(t, f.main, "config", "core.autocrlf", "false")
	commitFile(t, f.main, "shared.txt", "base\n")
	run(t, f.main, "worktree", "add", "-b", orchBranch, f.orch)
	// Leave the main checkout off main so tests can move main freely.
	return f
}

// worker adds a worker worktree with one commit.
func (f *fixture) worker(id, file, content string) domain.SessionID {
	dir := filepath.Join(f.root, id)
	run(f.t, f.main, "worktree", "add", "-b", "ao/"+id+"/root", dir, "main")
	commitFile(f.t, dir, file, content)
	f.workers[domain.SessionID(id)] = Worker{Workspace: dir, Branch: "ao/" + id + "/root"}
	return domain.SessionID(id)
}

func (f *fixture) service() *Service {
	return New(Deps{
		Project: func(context.Context, domain.ProjectID) (Project, error) {
			kind, repos := domain.ProjectKindSingleRepo, []Repo{{}}
			if f.repos != nil {
				kind, repos = domain.ProjectKindWorkspace, f.repos
			}
			return Project{Kind: kind, Orchestrator: orchestrator, Workspace: f.orch, Repos: repos}, nil
		},
		Worker: func(_ context.Context, _ domain.ProjectID, id domain.SessionID) (Worker, error) {
			return f.workers[id], nil
		},
		Bases:     fakeBases{remote: f.remote, resolved: &f.resolved},
		LocalBase: func(context.Context, string, string) (string, error) { return "refs/heads/main", nil },
		Managed:   f.managed,
		SetPreview: func(_ context.Context, _ domain.SessionID, url string) error {
			f.preview = url
			return nil
		},
		PreviewURL: func(context.Context, domain.SessionID) string { return f.preview },
		Branch:     branch,
		GitVersion: func(context.Context) (string, error) {
			if f.gitVersion != "" {
				return f.gitVersion, nil
			}
			return "git version 2.49.0.windows.1", nil
		},
	})
}

func (f *fixture) exists(name string) bool {
	_, err := os.Stat(filepath.Join(f.orch, name))
	return err == nil
}

func (f *fixture) state() string {
	return run(f.t, f.orch, "branch", "--show-current") + " " + run(f.t, f.orch, "rev-parse", "HEAD") + " " + run(f.t, f.orch, "status", "--porcelain")
}

func code(err error) string {
	var apiErr *apierr.Error
	if errors.As(err, &apiErr) {
		return apiErr.Code
	}
	return ""
}

func TestSyncMergesWorkersIntoStaging(t *testing.T) {
	f := newFixture(t)
	one := f.worker("w1", "one.txt", "1\n")
	two := f.worker("w2", "two.txt", "2\n")
	svc := f.service()

	if _, err := svc.Sync(context.Background(), "p", SyncRequest{Workers: []domain.SessionID{one}}); err != nil {
		t.Fatal(err)
	}
	// A later sync keeps earlier work and adds to it.
	result, err := svc.Sync(context.Background(), "p", SyncRequest{Workers: []domain.SessionID{two, one}})
	if err != nil {
		t.Fatal(err)
	}
	if got := run(t, f.orch, "branch", "--show-current"); got != branch {
		t.Fatalf("branch = %q, want %q", got, branch)
	}
	if !f.exists("one.txt") || !f.exists("two.txt") {
		t.Fatal("staging is missing merged work")
	}
	var results []string
	for _, m := range result.Repos[0].Merged {
		results = append(results, m.Result)
	}
	if got, want := strings.Join(results, ","), "already included,merged,already included"; got != want {
		t.Fatalf("results = %s, want %s", got, want)
	}
	resolved := f.resolved
	status, err := svc.Status(context.Background(), "p")
	if err != nil {
		t.Fatal(err)
	}
	if f.resolved != resolved {
		t.Fatal("status must not resolve the default branch through the remote")
	}
	includes := strings.Join(status.Repos[0].Includes, "|")
	if !strings.Contains(includes, "worker w1 (ao/w1/root)") || !strings.Contains(includes, "worker w2 (ao/w2/root)") {
		t.Fatalf("includes = %q", includes)
	}
	// The orchestrator's own branch is left alone.
	if run(t, f.orch, "rev-parse", orchBranch) != run(t, f.orch, "rev-parse", "main") {
		t.Fatal("orchestrator branch moved")
	}
}

func TestSyncConflictLeavesStagingUnchanged(t *testing.T) {
	f := newFixture(t)
	one := f.worker("w1", "shared.txt", "one\n")
	two := f.worker("w2", "shared.txt", "two\n")
	three := f.worker("w3", "three.txt", "3\n")
	svc := f.service()

	// A conflict on the very first sync creates no staging branch at all.
	before := f.state()
	_, err := svc.Sync(context.Background(), "p", SyncRequest{Workers: []domain.SessionID{one, two}})
	if code(err) != "STAGING_MERGE_CONFLICT" {
		t.Fatalf("err = %v, want merge conflict", err)
	}
	if f.state() != before {
		t.Fatalf("worktree changed: %s -> %s", before, f.state())
	}
	if out := run(t, f.orch, "branch", "--list", branch); out != "" {
		t.Fatalf("staging branch created: %q", out)
	}

	if _, err := svc.Sync(context.Background(), "p", SyncRequest{Workers: []domain.SessionID{one}}); err != nil {
		t.Fatal(err)
	}
	before = f.state()
	// The clean third worker is not merged either: it is all or nothing.
	_, err = svc.Sync(context.Background(), "p", SyncRequest{Workers: []domain.SessionID{three, two}})
	if code(err) != "STAGING_MERGE_CONFLICT" || !strings.Contains(err.Error(), "worker w2") || !strings.Contains(err.Error(), "shared.txt") {
		t.Fatalf("err = %v", err)
	}
	if f.state() != before || f.exists("three.txt") {
		t.Fatalf("staging changed: %s -> %s", before, f.state())
	}
}

func TestSyncFollowsDefaultBranchAndFreshDropsMerges(t *testing.T) {
	f := newFixture(t)
	one := f.worker("w1", "one.txt", "1\n")
	svc := f.service()
	if _, err := svc.Sync(context.Background(), "p", SyncRequest{Workers: []domain.SessionID{one}}); err != nil {
		t.Fatal(err)
	}
	commitFile(t, f.main, "released.txt", "r\n")
	if _, err := svc.Sync(context.Background(), "p", SyncRequest{}); err != nil {
		t.Fatal(err)
	}
	if !f.exists("released.txt") || !f.exists("one.txt") {
		t.Fatal("staging should hold the default branch and earlier work")
	}
	if _, err := svc.Sync(context.Background(), "p", SyncRequest{Fresh: true}); err != nil {
		t.Fatal(err)
	}
	if !f.exists("released.txt") || f.exists("one.txt") {
		t.Fatal("--fresh should rebuild from the default branch only")
	}
}

func TestSyncMergesPRHead(t *testing.T) {
	f := newFixture(t)
	origin := filepath.Join(f.root, "origin.git")
	run(t, f.root, "init", "--bare", origin)
	run(t, f.main, "remote", "add", "origin", origin)
	id := f.worker("w1", "pr.txt", "pr\n")
	run(t, f.workers[id].Workspace, "push", "origin", "HEAD:refs/pull/7/head")
	f.remote = "origin"

	result, err := f.service().Sync(context.Background(), "p", SyncRequest{PRs: []int{7}})
	if err != nil {
		t.Fatal(err)
	}
	if !f.exists("pr.txt") {
		t.Fatalf("PR head not merged: %+v", result)
	}
	if _, err := f.service().Sync(context.Background(), "p", SyncRequest{PRs: []int{8}}); code(err) != "STAGING_PR_NOT_FOUND" {
		t.Fatalf("err = %v", err)
	}
}

func TestSyncRefusesDirtyStaging(t *testing.T) {
	f := newFixture(t)
	if err := os.WriteFile(filepath.Join(f.orch, "shared.txt"), []byte("edited\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := f.service().Sync(context.Background(), "p", SyncRequest{})
	if code(err) != "STAGING_DIRTY" {
		t.Fatalf("err = %v", err)
	}
}

func TestStartRunsTheOrchestratorWorktree(t *testing.T) {
	f := newFixture(t)
	svc := f.service()
	if _, err := svc.Start(context.Background(), "p", "web"); code(err) != "STAGING_NOT_SYNCED" {
		t.Fatalf("err = %v, want not synced", err)
	}
	if _, err := svc.Sync(context.Background(), "p", SyncRequest{}); err != nil {
		t.Fatal(err)
	}
	status, err := svc.Start(context.Background(), "p", "web")
	if err != nil {
		t.Fatal(err)
	}
	if want := string(orchestrator) + " " + f.orch + " web"; len(f.managed.started) != 1 || f.managed.started[0] != want {
		t.Fatalf("started = %v, want %q", f.managed.started, want)
	}
	if f.preview != status.URL {
		t.Fatalf("browser preview = %q, want %q", f.preview, status.URL)
	}
	if _, err := svc.Stop(context.Background(), "p"); err != nil {
		t.Fatal(err)
	}
	if f.preview != "" {
		t.Fatalf("preview not cleared: %q", f.preview)
	}
}

func TestSyncPreservesIgnoredFiles(t *testing.T) {
	f := newFixture(t)
	// The worker's branch tracks a path that staging holds as an ignored local file.
	id := f.worker("w1", "local.env", "tracked\n")
	exclude := run(t, f.orch, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude")
	if err := os.MkdirAll(filepath.Dir(exclude), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exclude, []byte("local.env\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(f.orch, "local.env")
	if err := os.WriteFile(local, []byte("secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	before := f.state()

	_, err := f.service().Sync(context.Background(), "p", SyncRequest{Workers: []domain.SessionID{id}})
	if code(err) != "STAGING_APPLY_FAILED" {
		t.Fatalf("err = %v, want apply failure", err)
	}
	if content, err := os.ReadFile(local); err != nil || string(content) != "secret\n" {
		t.Fatalf("ignored file was replaced: %q %v", content, err)
	}
	if f.state() != before || run(t, f.orch, "branch", "--list", branch) != "" {
		t.Fatalf("staging changed: %s -> %s", before, f.state())
	}
}

// postCheckoutHook makes every checkout in the repository run script.
func (f *fixture) postCheckoutHook(script string) {
	hooks := filepath.Join(f.root, "hooks")
	if err := os.MkdirAll(hooks, 0o750); err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hooks, "post-checkout"), []byte("#!/bin/sh\n"+script+"\n"), 0o700); err != nil {
		f.t.Fatal(err)
	}
	run(f.t, f.main, "config", "core.hooksPath", filepath.ToSlash(hooks))
}

func TestSyncRestoresACheckoutThatFailedAfterGitMovedIt(t *testing.T) {
	f := newFixture(t)
	id := f.worker("w1", "one.txt", "1\n")
	f.postCheckoutHook("exit 1")
	before := f.state()

	_, err := f.service().Sync(context.Background(), "p", SyncRequest{Workers: []domain.SessionID{id}})
	if code(err) != "STAGING_APPLY_FAILED" || !strings.Contains(err.Error(), "left unchanged") {
		t.Fatalf("err = %v", err)
	}
	if f.state() != before || f.exists("one.txt") || run(t, f.orch, "branch", "--list", branch) != "" {
		t.Fatalf("staging changed: %s -> %s", before, f.state())
	}
}

func TestSyncReportsWhatItCouldNotRestore(t *testing.T) {
	f := newFixture(t)
	id := f.worker("w1", "one.txt", "1\n")
	// A hook that also edits a tracked file leaves something to clean up.
	f.postCheckoutHook("echo hooked >> shared.txt; exit 1")

	_, err := f.service().Sync(context.Background(), "p", SyncRequest{Workers: []domain.SessionID{id}})
	if code(err) != "STAGING_RESTORE_FAILED" || !strings.Contains(err.Error(), "local changes to tracked files") {
		t.Fatalf("err = %v", err)
	}
	if strings.Contains(err.Error(), "left unchanged") {
		t.Fatalf("must not claim staging was left unchanged: %v", err)
	}
}

func TestSyncNamesTheGitItNeeds(t *testing.T) {
	f := newFixture(t)
	f.gitVersion = "git version 2.34.1"
	before := f.state()
	_, err := f.service().Sync(context.Background(), "p", SyncRequest{})
	if code(err) != "STAGING_GIT_TOO_OLD" || !strings.Contains(err.Error(), "Git 2.38") || !strings.Contains(err.Error(), "2.34") {
		t.Fatalf("err = %v", err)
	}
	if f.state() != before {
		t.Fatalf("staging changed: %s", f.state())
	}
	f.gitVersion = "git version 3.0.0"
	if _, err := f.service().Sync(context.Background(), "p", SyncRequest{}); err != nil {
		t.Fatal(err)
	}
}

func TestStartRefusesAChildRepositoryOffStaging(t *testing.T) {
	f := newFixture(t)
	childMain := filepath.Join(f.root, "child")
	if err := os.MkdirAll(childMain, 0o750); err != nil {
		t.Fatal(err)
	}
	run(t, childMain, "init", "-b", "main")
	run(t, childMain, "config", "core.autocrlf", "false")
	commitFile(t, childMain, "child.txt", "child\n")
	child := filepath.Join(f.orch, "api")
	run(t, childMain, "worktree", "add", "-b", orchBranch, child)
	f.repos = []Repo{{}, {Path: "api"}}
	svc := f.service()
	if _, err := svc.Sync(context.Background(), "p", SyncRequest{}); err != nil {
		t.Fatal(err)
	}
	staged := run(t, child, "rev-parse", "HEAD")

	if err := svc.Eligible(context.Background(), "p", orchestrator); err != nil {
		t.Fatal(err)
	}
	if code(svc.Eligible(context.Background(), "p", "p-old")) != "STAGING_NOT_SYNCED" {
		t.Fatal("another session's checkout is not staging")
	}

	// A restart recreated the child on a new session branch; the root stayed.
	run(t, child, "switch", "-c", "ao/p-orchestrator-2")
	if err := svc.Eligible(context.Background(), "p", orchestrator); code(err) != "STAGING_NOT_SYNCED" {
		t.Fatalf("eligible = %v", err)
	}
	_, err := svc.Start(context.Background(), "p", "web")
	if code(err) != "STAGING_NOT_SYNCED" || !strings.Contains(err.Error(), "api") || len(f.managed.started) != 0 {
		t.Fatalf("err = %v, started = %v", err, f.managed.started)
	}
	if _, err := svc.Sync(context.Background(), "p", SyncRequest{}); err != nil {
		t.Fatal(err)
	}
	if got := run(t, child, "rev-parse", "HEAD"); got != staged {
		t.Fatalf("sync should restore the staged child commit: %s != %s", got, staged)
	}
	if _, err := svc.Start(context.Background(), "p", "web"); err != nil {
		t.Fatal(err)
	}
}

// Live's Restart must not launch while a sync is changing the checkout.
func TestRestartWaitsForARunningSync(t *testing.T) {
	f := newFixture(t)
	id := f.worker("w1", "one.txt", "1\n")
	svc := f.service()
	if _, err := svc.Sync(context.Background(), "p", SyncRequest{}); err != nil {
		t.Fatal(err)
	}
	inSync, release := make(chan struct{}), make(chan struct{})
	lookup := svc.deps.Worker
	svc.deps.Worker = func(ctx context.Context, project domain.ProjectID, session domain.SessionID) (Worker, error) {
		close(inSync)
		<-release
		return lookup(ctx, project, session)
	}
	synced := make(chan error, 1)
	go func() {
		_, err := svc.Sync(context.Background(), "p", SyncRequest{Workers: []domain.SessionID{id}})
		synced <- err
	}()
	<-inSync

	restarted := make(chan error, 1)
	go func() {
		_, err := svc.Restart(context.Background(), "p", orchestrator, "web")
		restarted <- err
	}()
	select {
	case err := <-restarted:
		t.Fatalf("restart ran during a sync: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	close(release)
	if err := <-synced; err != nil {
		t.Fatal(err)
	}
	if err := <-restarted; err != nil {
		t.Fatal(err)
	}
	if len(f.managed.started) != 1 || !f.exists("one.txt") {
		t.Fatalf("started = %v", f.managed.started)
	}
	if _, err := svc.Restart(context.Background(), "p", "p-old", "web"); code(err) != "STAGING_NOT_SYNCED" || len(f.managed.started) != 1 {
		t.Fatalf("another session's server: %v", err)
	}
}
