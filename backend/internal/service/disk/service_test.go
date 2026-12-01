package disk

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
)

type fakeStore struct {
	sessions []domain.SessionRecord
	projects []domain.ProjectRecord
	prs      map[domain.SessionID][]domain.PullRequest
	prErr    error
	// repos fails listing the repositories of a workspace project when set.
	reposErr  error
	worktrees map[domain.SessionID][]domain.SessionWorktreeRecord
}

func (f *fakeStore) ListAllSessions(context.Context) ([]domain.SessionRecord, error) {
	return f.sessions, nil
}
func (f *fakeStore) ListProjects(context.Context) ([]domain.ProjectRecord, error) {
	return f.projects, nil
}
func (f *fakeStore) ListWorkspaceRepos(context.Context, string) ([]domain.WorkspaceRepoRecord, error) {
	return nil, f.reposErr
}
func (f *fakeStore) ListSessionWorktrees(_ context.Context, id domain.SessionID) ([]domain.SessionWorktreeRecord, error) {
	return f.worktrees[id], nil
}
func (f *fakeStore) ListSessionCleanupFactsForSessions(context.Context, []domain.SessionID) (map[domain.SessionID]domain.SessionCleanupRecord, error) {
	return nil, nil
}
func (f *fakeStore) ListLiveReviewerHandles(context.Context) ([]domain.ReviewerHandle, error) {
	return nil, nil
}
func (f *fakeStore) ListRunningReviewRuns(context.Context) ([]domain.ReviewRun, error) {
	return nil, nil
}
func (f *fakeStore) SelectShellTerminalsBySessionID(context.Context, domain.SessionID) ([]shellterm.ShellTerminalRecord, error) {
	return nil, nil
}
func (f *fakeStore) ListPRsBySession(_ context.Context, id domain.SessionID) ([]domain.PullRequest, error) {
	return f.prs[id], f.prErr
}
func (f *fakeStore) StorageUsage(context.Context) (domain.StorageUsage, error) {
	return domain.StorageUsage{Tables: []domain.StorageTable{{Name: "events", Rows: 2, ApproxBytes: 20}}}, nil
}

func gitRun(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "core.autocrlf=false", "-c", "core.longpaths=true"}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=a", "GIT_AUTHOR_EMAIL=a@example.invalid",
		"GIT_COMMITTER_NAME=a", "GIT_COMMITTER_EMAIL=a@example.invalid")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %s: %v: %s", strings.Join(args, " "), err, out)
	}
}

type fixture struct {
	root, data, remote, repo string
	store                    *fakeStore
	// gitDirs are the directories the last report ran git in.
	gitDirs []string
}

// newFixture builds an AO home with one project: a remote, a main checkout and a
// pushed branch to hang worktrees on.
func newFixture(t *testing.T) *fixture {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{
		root: root, data: filepath.Join(root, "ao", "data"),
		remote: filepath.Join(root, "remote.git"), repo: filepath.Join(root, "repo"),
	}
	for _, dir := range []string{f.data, f.remote, f.repo, filepath.Join(root, "temp")} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	gitRun(t, f.remote, "init", "--bare", "--initial-branch=main")
	gitRun(t, f.repo, "init", "--initial-branch=main")
	gitRun(t, f.repo, "config", "core.autocrlf", "false")
	if err := os.WriteFile(filepath.Join(f.repo, ".gitignore"), []byte("node_modules/\n.env\n*.log\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A tracked file under a build-like name is not rebuildable.
	writeFile(t, filepath.Join(f.repo, "bin", "tool.sh"), 40)
	gitRun(t, f.repo, "add", ".")
	gitRun(t, f.repo, "commit", "-m", "start")
	gitRun(t, f.repo, "remote", "add", "origin", f.remote)
	gitRun(t, f.repo, "push", "origin", "main")
	f.store = &fakeStore{
		projects: []domain.ProjectRecord{{ID: "proj", Path: f.repo}},
		prs:      map[domain.SessionID][]domain.PullRequest{},
	}
	return f
}

func (f *fixture) worktree(t *testing.T, path, branch string) string {
	t.Helper()
	gitRun(t, f.repo, "worktree", "add", "-b", branch, path)
	return path
}

func (f *fixture) managed(name string) string {
	return filepath.Join(f.data, "worktrees", "proj", name)
}

func (f *fixture) session(id, path string, terminated bool) {
	f.store.sessions = append(f.store.sessions, domain.SessionRecord{
		ID: domain.SessionID(id), ProjectID: "proj", Kind: domain.KindWorker, DisplayName: "name of " + id,
		IsTerminated: terminated, Activity: domain.Activity{State: domain.ActivityIdle},
		Metadata: domain.SessionMetadata{WorkspacePath: path},
	})
}

func (f *fixture) report(t *testing.T) Report {
	t.Helper()
	deps := Deps{
		Store: f.store, DataDir: f.data, HomeDir: filepath.Join(f.root, "home"),
		TempDir: filepath.Join(f.root, "temp"), Getenv: func(string) string { return "" },
		onGit: func(dir string) { f.gitDirs = append(f.gitDirs, dir) },
	}
	f.gitDirs = nil
	service := New(context.Background(), deps)
	service.Start()
	service.Wait()
	state := service.State()
	if state.Report == nil {
		t.Fatalf("no report: %+v", state)
	}
	return *state.Report
}

// ranGit reports whether the last report ran any git command in dir.
func (f *fixture) ranGit(dir string) bool {
	return slices.ContainsFunc(f.gitDirs, func(ran string) bool { return samePath(ran, dir) })
}

// pr records a pull request of a session whose head is what dir has checked out.
func (f *fixture) pr(t *testing.T, session string, number int, state, dir string) {
	t.Helper()
	f.prAt(session, number, state, head(t, dir))
}

func (f *fixture) prAt(session string, number int, state, sha string) {
	id := domain.SessionID(session)
	f.store.prs[id] = append(f.store.prs[id], domain.PullRequest{
		Number: number, URL: fmt.Sprintf("https://github.com/o/r/pull/%d", number),
		Merged: state == prMerged, Closed: state == prClosed, HeadSHA: sha,
	})
}

func head(t *testing.T, dir string) string {
	t.Helper()
	out, err := exec.Command("git", "-C", dir, "rev-parse", "HEAD").Output()
	if err != nil {
		t.Fatalf("rev-parse in %s: %v", dir, err)
	}
	return strings.TrimSpace(string(out))
}

func row(t *testing.T, report Report, name string) Worktree {
	t.Helper()
	for _, w := range report.Worktrees {
		if w.Name == name {
			return w
		}
	}
	t.Fatalf("no row %q in %+v (warnings %v)", name, report.Worktrees, report.Warnings)
	return Worktree{}
}

// snapshot records every file under root with its content size and change time.
func snapshot(t *testing.T, root string) []string {
	t.Helper()
	var files []string
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if entry.IsDir() {
			files = append(files, path)
			return nil
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		files = append(files, fmt.Sprintf("%s %d %d %x", path, info.Size(), info.ModTime().UnixNano(), content))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func TestReportShowsKnownAndUnknownWorktreesAndChangesNothing(t *testing.T) {
	f := newFixture(t)
	done := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
	f.session("proj-1", done, true)
	writeFile(t, filepath.Join(done, "node_modules", "dep", "index.js"), 5000)
	open := f.worktree(t, f.managed("proj-2"), "ao/proj-2/root")
	f.session("proj-2", open, false)
	// Made by a session itself: AO has no record of either.
	f.worktree(t, f.managed("proj-1-fix"), "extra-fix")
	sibling := f.worktree(t, filepath.Join(f.root, "proj-2-mail"), "extra-mail")
	dirty := f.worktree(t, f.managed("proj-3"), "ao/proj-3/root")
	f.session("proj-3", dirty, true)
	writeFile(t, filepath.Join(dirty, "new.txt"), 3)
	unpushed := f.worktree(t, f.managed("proj-4"), "ao/proj-4/root")
	f.session("proj-4", unpushed, true)
	writeFile(t, filepath.Join(unpushed, "work.txt"), 3)
	gitRun(t, unpushed, "add", ".")
	gitRun(t, unpushed, "commit", "-m", "local only")
	secrets := f.worktree(t, f.managed("proj-5"), "ao/proj-5/root")
	f.session("proj-5", secrets, true)
	writeFile(t, filepath.Join(secrets, ".env"), 12)
	detached := f.worktree(t, f.managed("proj-6"), "ao/proj-6/root")
	f.session("proj-6", detached, true)
	gitRun(t, detached, "checkout", "--detach")
	writeFile(t, filepath.Join(f.managed("loose"), "notes.txt"), 8)
	writeFile(t, filepath.Join(f.root, "temp", "ao-lintclone", "x"), 100)
	writeFile(t, filepath.Join(f.root, "temp", "unrelated", "x"), 100)
	writeFile(t, filepath.Join(f.data, "ao.db"), 4096)

	f.pr(t, "proj-1", 1, prMerged, done)
	f.pr(t, "proj-5", 5, prMerged, secrets)

	before := snapshot(t, f.root)
	report := f.report(t)
	if after := snapshot(t, f.root); !slices.Equal(before, after) {
		t.Fatalf("the report changed the disk:\nbefore %d entries\nafter %d entries", len(before), len(after))
	}

	got := row(t, report, "proj-1")
	if !got.Known || got.Verdict != VerdictYes || got.SessionState != "terminated" || got.Git.Status != GitClean {
		t.Fatalf("finished clean worktree = %+v", got)
	}
	if got.RebuildableBytes != 5000 || len(got.Rebuildable) != 1 || got.Rebuildable[0].Name != "node_modules" {
		t.Fatalf("rebuildable = %d %+v; a tracked bin/ must not count", got.RebuildableBytes, got.Rebuildable)
	}
	for _, tc := range []struct {
		name    string
		verdict Verdict
		rule    Rule
	}{
		{"proj-2", VerdictNo, RuleLiveAgent},
		{"proj-3", VerdictNo, RuleUntracked},
		{"proj-4", VerdictNo, RuleUnpushed},
		{"proj-5", VerdictNo, RuleLocalFiles},
		{"proj-6", VerdictNo, RuleDetached},
		{"proj-2-mail", VerdictNo, RuleOwnerOpen},
		{"loose", VerdictUnknown, RuleNotAWorktree},
	} {
		if got := row(t, report, tc.name); got.Verdict != tc.verdict || got.Rule != tc.rule {
			t.Errorf("%s: verdict %s/%s, want %s/%s (%+v)", tc.name, got.Verdict, got.Rule, tc.verdict, tc.rule, got)
		}
	}

	extra := row(t, report, "proj-1-fix")
	if extra.Known || extra.OwnerSessionID != "proj-1" || extra.OwnerSessionName != "name of proj-1" || extra.Outside {
		t.Fatalf("unknown worktree = %+v", extra)
	}
	outside := row(t, report, "proj-2-mail")
	if outside.Known || !outside.Outside || outside.OwnerSessionID != "proj-2" || pathKey(outside.Path) != pathKey(sibling) {
		t.Fatalf("sibling worktree = %+v", outside)
	}
	if report.Totals.UnknownWorktrees != 3 || report.Totals.Worktrees != 9 {
		t.Fatalf("totals = %+v", report.Totals)
	}
	if len(report.Temp) != 1 || report.Temp[0].Bytes != 100 {
		t.Fatalf("temp = %+v, want only AO's own leftovers", report.Temp)
	}
	if report.Database == nil || report.Database.Bytes != 4096 || len(report.Database.Tables) != 1 {
		t.Fatalf("database = %+v", report.Database)
	}
	if report.Disk == nil || report.Disk.FreeBytes <= 0 || report.GeneratedAt.IsZero() {
		t.Fatalf("disk = %+v at %v", report.Disk, report.GeneratedAt)
	}
}

func TestReportNeverSaysYesForAnUnreadableFile(t *testing.T) {
	// Ignored by git, so only the walk can notice that it cannot be read; and a
	// tracked file under a build-named directory git does not take for rebuildable.
	for _, name := range []string{"debug.log", "bin/tool.sh"} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			done := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
			f.session("proj-1", done, true)
			f.pr(t, "proj-1", 1, prMerged, done)
			locked := filepath.Join(done, filepath.FromSlash(name))
			if name == "debug.log" {
				writeFile(t, locked, 5)
			}
			lockFile(t, locked)

			got := row(t, f.report(t), "proj-1")
			// git may call the locked tracked file changed or clean, by its metadata; either way it is not yes.
			if !got.SizeUnknown || got.Verdict == VerdictYes {
				t.Fatalf("worktree with a locked %s = %+v", name, got)
			}
		})
	}
}

// Build output git confirms rebuildable is not opened, so a locked file there
// does not hold the worktree back.
func TestReportDoesNotOpenConfirmedRebuildableOutput(t *testing.T) {
	f := newFixture(t)
	done := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
	f.session("proj-1", done, true)
	f.pr(t, "proj-1", 1, prMerged, done)
	locked := filepath.Join(done, "node_modules", "dep", "index.js")
	writeFile(t, locked, 5)
	lockFile(t, locked)

	if got := row(t, f.report(t), "proj-1"); got.SizeUnknown || got.Verdict != VerdictYes {
		t.Fatalf("worktree with a locked file in node_modules = %+v", got)
	}
}

func TestCancelKeepsThePreviousReport(t *testing.T) {
	f := newFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	service := New(ctx, Deps{Store: f.store, DataDir: f.data, TempDir: f.root, Getenv: func(string) string { return "" }})
	service.Start()
	state := service.Cancel()
	if state.Running || state.Report != nil || state.Error != "" {
		t.Fatalf("cancelled state = %+v", state)
	}
}

// Cancelling one run while the next one starts must neither panic nor wait for
// the wrong run.
func TestCancelAndRestartConcurrently(t *testing.T) {
	root := t.TempDir()
	service := New(context.Background(), Deps{
		Store: &fakeStore{}, DataDir: filepath.Join(root, "data"), HomeDir: root,
		TempDir: root, Getenv: func(string) string { return "" },
	})
	var group sync.WaitGroup
	for range 4 {
		group.Add(2)
		go func() {
			defer group.Done()
			for range 25 {
				service.Start()
			}
		}()
		go func() {
			defer group.Done()
			for range 25 {
				service.Cancel()
			}
		}()
	}
	group.Wait()
	if state := service.Cancel(); state.Running {
		t.Fatalf("state after the last cancel = %+v", state)
	}
}

// A checkout AO knows nothing about must not get its configured programs run.
func TestReportRunsNothingTheRepositoryConfigures(t *testing.T) {
	f := newFixture(t)
	f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
	marker := filepath.Join(f.root, "monitor-ran")
	gitRun(t, f.repo, "config", "core.fsmonitor", "echo ran > '"+filepath.ToSlash(marker)+"'; false")

	f.report(t)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("the report ran core.fsmonitor (stat: %v)", err)
	}
}

// A partial clone must not fetch the objects the report asks about.
func TestReportDoesNotFetchIntoAPartialClone(t *testing.T) {
	f := newFixture(t)
	gitRun(t, f.remote, "config", "uploadpack.allowFilter", "true")
	partial := filepath.Join(f.root, "partial")
	gitRun(t, f.root, "clone", "--filter=blob:none", "file:///"+strings.TrimPrefix(filepath.ToSlash(f.remote), "/"), partial)
	f.store.projects = []domain.ProjectRecord{{ID: "proj", Path: partial}}
	done := f.managed("proj-1")
	gitRun(t, partial, "worktree", "add", "-b", "ao/proj-1/root", done)
	f.session("proj-1", done, true)
	// An unpushed commit, so the merged head has to be looked up.
	gitRun(t, done, "commit", "--allow-empty", "-m", "local only")
	// A merged head the partial clone does not have.
	gitRun(t, f.repo, "checkout", "-b", "elsewhere")
	writeFile(t, filepath.Join(f.repo, "new.txt"), 3)
	gitRun(t, f.repo, "add", "new.txt")
	gitRun(t, f.repo, "commit", "-m", "elsewhere")
	gitRun(t, f.repo, "push", "origin", "elsewhere")
	f.pr(t, "proj-1", 1, prMerged, f.repo)
	before := snapshot(t, filepath.Join(partial, ".git", "objects"))

	got := row(t, f.report(t), "proj-1")
	if after := snapshot(t, filepath.Join(partial, ".git", "objects")); !slices.Equal(before, after) {
		t.Fatalf("the report fetched objects: %d entries became %d", len(before), len(after))
	}
	if !f.ranGit(done) || got.Verdict != VerdictNo || got.Rule != RuleUnpushed {
		t.Fatalf("worktree of a partial clone = %+v", got)
	}
}

// Many tracked settings files must not hide a later ignored one.
func TestReportFindsAnIgnoredLocalFileAfterManyTrackedOnes(t *testing.T) {
	f := newFixture(t)
	done := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
	f.session("proj-1", done, true)
	for i := range maxLocalFiles + 10 {
		writeFile(t, filepath.Join(done, fmt.Sprintf("a%02d.local.json", i)), 2)
	}
	gitRun(t, done, "add", ".")
	gitRun(t, done, "commit", "-m", "settings fixtures")
	gitRun(t, done, "push", "origin", "ao/proj-1/root")
	f.pr(t, "proj-1", 1, prMerged, done)
	// In a folder, so the walk reaches it after every file above.
	writeFile(t, filepath.Join(done, "z", ".env"), 5)

	got := row(t, f.report(t), "proj-1")
	if got.Verdict != VerdictNo || got.Rule != RuleLocalFiles || !slices.Equal(got.LocalFiles, []string{"z/.env"}) {
		t.Fatalf("verdict %s/%s, local files %v", got.Verdict, got.Rule, got.LocalFiles)
	}
}
