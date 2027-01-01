package disk

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// merged sets up a finished, clean worktree whose only pull request is merged.
func (f *fixture) merged(t *testing.T, name string) string {
	t.Helper()
	dir := f.worktree(t, f.managed(name), "ao/"+name+"/root")
	f.session(name, dir, true)
	f.pr(t, name, 1, prMerged, dir)
	return dir
}

// A tracked file with an active filter must not get its filter run.
func TestReportRunsNoContentFilter(t *testing.T) {
	for _, tc := range []struct {
		name, key string
		unknown   bool
	}{
		{name: "clean filter", key: "filter.mark.clean"},
		{name: "process filter", key: "filter.mark.process"},
		{name: "filter that cannot be named on a command line", key: "filter.a=b.clean", unknown: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			done := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
			f.session("proj-1", done, true)
			writeFile(t, filepath.Join(done, "data.txt"), 5)
			if err := os.WriteFile(filepath.Join(done, ".gitattributes"), []byte("*.txt filter="+tc.key[len("filter."):strings.LastIndex(tc.key, ".")]+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			gitRun(t, done, "add", ".")
			gitRun(t, done, "commit", "-m", "filtered file")
			f.pr(t, "proj-1", 1, prMerged, done)

			marker := filepath.Join(f.root, "filter-ran")
			program := "echo ran >> '" + filepath.ToSlash(marker) + "'; cat"
			gitRun(t, f.repo, "config", tc.key, program)
			gitRun(t, f.repo, "config", "filter.mark.required", "true")
			// A changed time makes git read the file again.
			touch := func() {
				if err := os.Chtimes(filepath.Join(done, "data.txt"), time.Now(), time.Unix(1e9, 0)); err != nil {
					t.Fatal(err)
				}
			}
			touch()
			// The control: plain git does run it.
			if tc.key != "filter.a=b.clean" {
				// A process filter that is no filter fails git; only the marker matters.
				_ = exec.Command("git", "-C", done, "status").Run()
				if _, err := os.Stat(marker); err != nil {
					t.Fatalf("the filter did not run under plain git (stat: %v)", err)
				}
				if err := os.Remove(marker); err != nil {
					t.Fatal(err)
				}
				touch()
			}
			// Git does not wait for a filter program it gave up on, so the
			// control step can leave its shell and `cat` alive for a moment.
			// The report would list them as live processes of the checkout and
			// answer "no" for a reason that has nothing to do with filters.
			waitForNoProcessesUsing(t, done)

			report := f.report(t)
			got := row(t, report, "proj-1")
			if _, err := os.Stat(marker); !os.IsNotExist(err) {
				t.Fatalf("the report ran a content filter (stat: %v)", err)
			}
			if tc.unknown {
				if got.Git.Status != GitUnknown || got.Verdict == VerdictYes || !slices.ContainsFunc(report.Warnings, func(w string) bool { return strings.Contains(w, "content filter") }) {
					t.Fatalf("row = %+v (warnings %v)", got, report.Warnings)
				}
				return
			}
			// Without the filter the file is as committed, so it reads as clean.
			if got.Git.Status != GitClean || got.Verdict != VerdictYes {
				t.Fatalf("row = %+v (warnings %v)", got, report.Warnings)
			}
		})
	}
}

// waitForNoProcessesUsing waits until no process runs from dir or names it,
// the same view of the machine the report takes. It fails, naming what is
// left, if something outlives the wait.
func waitForNoProcessesUsing(t *testing.T, dir string) {
	t.Helper()
	roots := []string{pathKey(dir)}
	if resolved, err := filepath.EvalSymlinks(dir); err == nil && pathKey(resolved) != roots[0] {
		roots = append(roots, pathKey(resolved))
	}
	deadline := time.Now().Add(30 * time.Second)
	for {
		processes, err := listProcesses(context.Background())
		if err != nil {
			t.Fatalf("list processes: %v", err)
		}
		var left []string
		for _, root := range roots {
			left = append(left, processesUsing(processes, root, os.Getpid())...)
		}
		if len(left) == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("processes still use %s: %v", dir, left)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A child worktree of the session that no listing led to must not be lost
// behind a clean parent.
func TestReportDoesNotLetAParentGoWithAnUnverifiedChild(t *testing.T) {
	f := newFixture(t)
	parent := f.merged(t, "proj-1")
	f.store.projects[0].Kind = domain.ProjectKindWorkspace
	f.store.reposErr = errors.New("repositories are not readable")
	// Workspace registration keeps the children out of the parent.
	writeFile(t, filepath.Join(f.repo, ".git", "info", "exclude"), 0)
	if err := os.WriteFile(filepath.Join(f.repo, ".git", "info", "exclude"), []byte("child/\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	childRepo := filepath.Join(f.root, "child-repo")
	gitRun(t, f.root, "clone", f.remote, childRepo)
	child := filepath.Join(parent, "child")
	gitRun(t, childRepo, "worktree", "add", "-b", "ao/proj-1/child", child)
	writeFile(t, filepath.Join(child, "work.txt"), 4)
	f.store.worktrees = map[domain.SessionID][]domain.SessionWorktreeRecord{"proj-1": {{SessionID: "proj-1", WorktreePath: child}}}

	got := row(t, f.report(t), "proj-1")
	if got.Verdict == VerdictYes || got.Git.Status != GitUnknown {
		t.Fatalf("parent with a dirty child = %+v", got)
	}
}

// The session's record alone is enough: a recorded child that no repository
// shows still keeps the parent.
func TestReportDoesNotLetAParentGoWithARecordedChildNothingChecked(t *testing.T) {
	f := newFixture(t)
	parent := f.merged(t, "proj-1")
	writeFile(t, filepath.Join(f.repo, ".git", "info", "exclude"), 0)
	if err := os.WriteFile(filepath.Join(f.repo, ".git", "info", "exclude"), []byte("child/\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(parent, "child")
	writeFile(t, filepath.Join(child, "work.txt"), 4)
	f.store.worktrees = map[domain.SessionID][]domain.SessionWorktreeRecord{"proj-1": {{SessionID: "proj-1", WorktreePath: child}}}

	if got := row(t, f.report(t), "proj-1"); got.Verdict == VerdictYes || got.Git.Status != GitUnknown {
		t.Fatalf("parent with a recorded child = %+v", got)
	}
	// A child that is gone holds nothing.
	if err := os.RemoveAll(child); err != nil {
		t.Fatal(err)
	}
	if got := row(t, f.report(t), "proj-1"); got.Verdict != VerdictYes {
		t.Fatalf("parent with a vanished child = %+v", got)
	}
}

// A repository of its own inside the tree goes with it, listed or not.
func TestReportKeepsAWorktreeWithAnotherRepositoryInIt(t *testing.T) {
	f := newFixture(t)
	done := f.merged(t, "proj-1")
	gitRun(t, f.root, "init", filepath.Join(done, "node_modules", "dep"))

	if got := row(t, f.report(t), "proj-1"); got.Verdict == VerdictYes || got.Git.Status != GitUnknown {
		t.Fatalf("worktree with a repository in an ignored folder = %+v", got)
	}
}

// Changes git is told not to look at are changes all the same.
func TestReportDoesNotTrustFilesGitIsToldNotToCheck(t *testing.T) {
	for _, flag := range []string{"--skip-worktree", "--assume-unchanged"} {
		t.Run(flag, func(t *testing.T) {
			f := newFixture(t)
			done := f.merged(t, "proj-1")
			writeFile(t, filepath.Join(done, "bin", "tool.sh"), 99)
			gitRun(t, done, "update-index", flag, "bin/tool.sh")

			got := row(t, f.report(t), "proj-1")
			if got.Verdict == VerdictYes || got.Git.Status != GitUnknown {
				t.Fatalf("worktree with a hidden change = %+v", got)
			}
		})
	}
}

func TestReportKeepsFilesInAnUncheckedSubmodule(t *testing.T) {
	f := newFixture(t)
	done := f.merged(t, "proj-1")
	gitRun(t, done, "update-index", "--add", "--cacheinfo", "160000,1234567890123456789012345678901234567890,sub")
	writeFile(t, filepath.Join(done, "sub", "notes.txt"), 3)

	if got := row(t, f.report(t), "proj-1"); got.Verdict == VerdictYes || got.Git.Status != GitUnknown {
		t.Fatalf("worktree with files in a submodule folder = %+v", got)
	}
}

// Settings files count wherever they are, also under a build-named directory
// that holds something tracked.
func TestReportFindsAnIgnoredSettingsFileUnderATrackedBuildDirectory(t *testing.T) {
	f := newFixture(t)
	done := f.merged(t, "proj-1")
	// bin/tool.sh is tracked, so git does not take bin for rebuildable.
	writeFile(t, filepath.Join(done, "bin", ".env"), 7)

	got := row(t, f.report(t), "proj-1")
	if got.Verdict != VerdictNo || got.Rule != RuleLocalFiles || !slices.Equal(got.LocalFiles, []string{"bin/.env"}) || len(got.Rebuildable) != 0 {
		t.Fatalf("verdict %s/%s, local files %v, rebuildable %v", got.Verdict, got.Rule, got.LocalFiles, got.Rebuildable)
	}
}

func TestReportCountsPackageShippedSettingsFilesApart(t *testing.T) {
	for _, tc := range []struct {
		name  string
		files []string
		rule  Rule
		count int
	}{
		{name: "in packages", files: []string{"node_modules/bottleneck/.env", "node_modules/@scope/pkg/.claude/settings.local.json"}, rule: RulePackageFiles, count: 2},
		{name: "directly in node_modules", files: []string{"node_modules/.env"}, rule: RuleLocalFiles},
		{name: "directly in a scope", files: []string{"node_modules/@scope/.env"}, rule: RuleLocalFiles},
		{name: "in a dot directory", files: []string{"node_modules/.cache/app.db"}, rule: RuleLocalFiles},
		{name: "in a package and elsewhere", files: []string{"node_modules/bottleneck/.env", ".env"}, rule: RuleLocalFiles, count: 1},
		{name: "in another build directory", files: []string{"dist/pkg/.env"}, rule: RuleLocalFiles},
		{name: "inside a nested node_modules of a build directory", files: []string{"dist/node_modules/pkg/.env"}, rule: RuleLocalFiles},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			done := f.merged(t, "proj-1")
			for _, file := range tc.files {
				writeFile(t, filepath.Join(done, filepath.FromSlash(file)), 3)
			}

			got := row(t, f.report(t), "proj-1")
			if got.Verdict != VerdictNo || got.Rule != tc.rule || got.PackageFiles != tc.count {
				t.Fatalf("verdict %s/%s with %d package files, want %s with %d (local files %v)", got.Verdict, got.Rule, got.PackageFiles, tc.rule, tc.count, got.LocalFiles)
			}
		})
	}
}

// The package reason only counts what nothing else holds back.
func TestReportKeepsEveryOtherReasonAheadOfPackageShippedFiles(t *testing.T) {
	f := newFixture(t)
	done := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
	f.session("proj-1", done, true)
	writeFile(t, filepath.Join(done, "node_modules", "bottleneck", ".env"), 3)

	// No pull request.
	if got := row(t, f.report(t), "proj-1"); got.Rule != RuleNoPR {
		t.Fatalf("rule = %s", got.Rule)
	}
	// A locked file in the tree.
	f.pr(t, "proj-1", 1, prMerged, done)
	locked := filepath.Join(done, "debug.log")
	writeFile(t, locked, 5)
	lockFile(t, locked)
	if got := row(t, f.report(t), "proj-1"); got.Verdict != VerdictUnknown || got.Rule != RuleUnreadable {
		t.Fatalf("verdict %s/%s", got.Verdict, got.Rule)
	}
}

// Another session in a directory inside this one is as good as an open session.
func TestReportKeepsADirectoryWithAnotherSessionInside(t *testing.T) {
	f := newFixture(t)
	done := f.merged(t, "proj-1")
	f.session("proj-9", filepath.Join(done, "inner"), false)

	if got := row(t, f.report(t), "proj-1"); got.Verdict != VerdictNo || got.Rule != RuleLiveAgent {
		t.Fatalf("verdict %s/%s", got.Verdict, got.Rule)
	}
}
