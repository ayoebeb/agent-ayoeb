package disk

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// A checkout no registered project lists gets no git process at all.
func TestReportRunsNoGitOutsideTheProjectsWorktrees(t *testing.T) {
	f := newFixture(t)
	listed := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
	f.session("proj-1", listed, true)
	f.pr(t, "proj-1", 1, prMerged, listed)

	// A temporary clone a session worked in, and one nobody knows.
	clone := f.managed("proj-2")
	gitRun(t, f.root, "clone", f.remote, clone)
	f.session("proj-2", clone, true)
	f.pr(t, "proj-2", 2, prMerged, clone)
	loose := f.managed("loose-clone")
	gitRun(t, f.root, "clone", f.remote, loose)
	// A worktree of a repository that is not a project.
	other := filepath.Join(f.root, "other")
	gitRun(t, f.root, "clone", f.remote, other)
	foreign := f.managed("foreign")
	gitRun(t, other, "worktree", "add", "-b", "foreign", foreign)
	// A directory that names a listed worktree's git directory as its own.
	copied := f.managed("copied")
	pointer, err := os.ReadFile(filepath.Join(listed, ".git"))
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(copied, "file.txt"), 3)
	if err := os.WriteFile(filepath.Join(copied, ".git"), pointer, 0o600); err != nil {
		t.Fatal(err)
	}

	report := f.report(t)
	if got := row(t, report, "proj-1"); !f.ranGit(listed) || got.Verdict != VerdictYes {
		t.Fatalf("listed worktree = %+v (warnings %v)", got, report.Warnings)
	}
	for _, dir := range []string{clone, loose, foreign, copied} {
		got := row(t, report, filepath.Base(dir))
		if got.Git.Status != GitUnknown || got.Verdict == VerdictYes || got.Bytes == 0 {
			t.Errorf("%s = %+v", dir, got)
		}
		if f.ranGit(dir) {
			t.Errorf("git ran in %s", dir)
		}
	}
	if got := row(t, report, "proj-2"); got.Rule != RuleGitUnknown || len(got.Rebuildable) != 0 {
		t.Errorf("clone of a known session = %+v", got)
	}
}

// AO sets extensions.worktreeConfig itself; only settings in the worktree's own
// config.worktree rule git out.
func TestReportReadsTheWorktreesOwnConfigFile(t *testing.T) {
	for _, tc := range []struct {
		name    string
		arrange func(t *testing.T, path string)
		trusted bool
	}{
		{name: "no file", arrange: func(*testing.T, string) {}, trusted: true},
		{name: "empty file", arrange: func(t *testing.T, path string) { writeFile(t, path, 0) }, trusted: true},
		{name: "settings", arrange: func(t *testing.T, path string) {
			if err := os.WriteFile(path, []byte("[core]\n\tfsmonitor = true\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "unreadable file", arrange: func(t *testing.T, path string) {
			writeFile(t, path, 0)
			lockFile(t, path)
		}},
		{name: "not a regular file", arrange: func(t *testing.T, path string) {
			if err := os.Mkdir(path, 0o750); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "link", arrange: func(t *testing.T, path string) {
			target := path + ".target"
			writeFile(t, target, 0)
			if err := os.Symlink(target, path); err != nil {
				t.Skipf("no symlinks here: %v", err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			done := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
			f.session("proj-1", done, true)
			f.pr(t, "proj-1", 1, prMerged, done)
			gitRun(t, f.repo, "config", "extensions.worktreeConfig", "true")
			gitDir, _, err := gitDirs(done)
			if err != nil {
				t.Fatal(err)
			}
			tc.arrange(t, filepath.Join(gitDir, "config.worktree"))

			report := f.report(t)
			got := row(t, report, "proj-1")
			if tc.trusted {
				if !f.ranGit(done) || got.Git.Status != GitClean || got.Verdict != VerdictYes {
					t.Fatalf("row = %+v (warnings %v)", got, report.Warnings)
				}
				return
			}
			if f.ranGit(done) || got.Git.Status != GitUnknown || got.Verdict != VerdictUnknown || got.Rule != RuleGitUnknown {
				t.Fatalf("row = %+v, git ran: %v", got, f.ranGit(done))
			}
			if !slices.ContainsFunc(report.Warnings, func(w string) bool { return strings.Contains(w, "config.worktree") }) {
				t.Fatalf("warnings = %v", report.Warnings)
			}
		})
	}
}

// `git status` would enter a checked-out submodule, under that one's config.
func TestReportLeavesCheckedOutSubmodulesUnknown(t *testing.T) {
	f := newFixture(t)
	nested := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
	f.session("proj-1", nested, true)
	gitRun(t, nested, "update-index", "--add", "--cacheinfo", "160000,1234567890123456789012345678901234567890,sub")
	writeFile(t, filepath.Join(nested, "sub", ".git"), 3)
	// A submodule nobody checked out is not entered by git, so it hides nothing.
	unused := f.worktree(t, f.managed("proj-2"), "ao/proj-2/root")
	f.session("proj-2", unused, true)
	gitRun(t, unused, "update-index", "--add", "--cacheinfo", "160000,1234567890123456789012345678901234567890,sub")
	if err := os.Mkdir(filepath.Join(unused, "sub"), 0o750); err != nil {
		t.Fatal(err)
	}

	report := f.report(t)
	if got := row(t, report, "proj-1"); got.Git.Status != GitUnknown || got.Verdict == VerdictYes {
		t.Errorf("proj-1 = %+v (warnings %v)", got, report.Warnings)
	}
	if got := row(t, report, "proj-2"); got.Git.Status != GitDirty {
		t.Errorf("proj-2 = %+v (warnings %v), want its state read", got, report.Warnings)
	}
}
