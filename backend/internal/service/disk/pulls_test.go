package disk

import (
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// A worktree may go only when every pull request of its session is merged and
// what it has checked out is part of a merged one.
func TestReportLetsAWorktreeGoOnlyWhenItsWorkIsMerged(t *testing.T) {
	const branch = "ao/proj-1/root"
	commit := func(t *testing.T, dir, name string) {
		writeFile(t, filepath.Join(dir, name), 3)
		gitRun(t, dir, "add", name)
		gitRun(t, dir, "commit", "-m", name)
	}
	push := func(t *testing.T, dir string) { gitRun(t, dir, "push", "origin", branch) }
	// merged records the pushed work as a merged pull request.
	merged := func(t *testing.T, f *fixture, dir string) {
		push(t, dir)
		f.pr(t, "proj-1", 1, prMerged, dir)
	}

	for _, tc := range []struct {
		name     string
		arrange  func(t *testing.T, f *fixture, dir string)
		verdict  Verdict
		rule     Rule
		unpushed int
		listed   []string
	}{
		{
			name: "merged and equal to HEAD, branch deleted on the remote",
			arrange: func(t *testing.T, f *fixture, dir string) {
				merged(t, f, dir)
				gitRun(t, dir, "push", "origin", "--delete", branch)
			},
			verdict: VerdictYes, listed: []string{"1 merged"},
		},
		{
			name: "HEAD behind the merged head",
			arrange: func(t *testing.T, f *fixture, dir string) {
				commit(t, dir, "second.txt")
				merged(t, f, dir)
				gitRun(t, dir, "reset", "--hard", "HEAD~1")
			},
			verdict: VerdictYes, listed: []string{"1 merged"},
		},
		{
			name: "merged with an unpushed commit on top",
			arrange: func(t *testing.T, f *fixture, dir string) {
				merged(t, f, dir)
				commit(t, dir, "later.txt")
			},
			verdict: VerdictNo, rule: RuleUnpushed, unpushed: 1, listed: []string{"1 merged"},
		},
		{
			name: "merged with a pushed commit on top",
			arrange: func(t *testing.T, f *fixture, dir string) {
				merged(t, f, dir)
				commit(t, dir, "later.txt")
				push(t, dir)
			},
			verdict: VerdictUnknown, rule: RuleNotInMergedPR, listed: []string{"1 merged"},
		},
		{
			name: "merged head this clone does not have",
			arrange: func(t *testing.T, f *fixture, dir string) {
				push(t, dir)
				f.prAt("proj-1", 1, prMerged, strings.Repeat("1", 40))
			},
			verdict: VerdictUnknown, rule: RuleNotInMergedPR, listed: []string{"1 merged"},
		},
		{
			name: "open",
			arrange: func(t *testing.T, f *fixture, dir string) {
				push(t, dir)
				f.pr(t, "proj-1", 1, prOpen, dir)
			},
			verdict: VerdictNo, rule: RulePRNotMerged, listed: []string{"1 open"},
		},
		{
			name: "closed without merge",
			arrange: func(t *testing.T, f *fixture, dir string) {
				push(t, dir)
				f.pr(t, "proj-1", 1, prClosed, dir)
			},
			verdict: VerdictNo, rule: RulePRNotMerged, listed: []string{"1 closed"},
		},
		{
			name: "several, one still open",
			arrange: func(t *testing.T, f *fixture, dir string) {
				merged(t, f, dir)
				f.pr(t, "proj-1", 2, prOpen, dir)
			},
			verdict: VerdictNo, rule: RulePRNotMerged, listed: []string{"1 merged", "2 open"},
		},
		{
			name: "several, all merged",
			arrange: func(t *testing.T, f *fixture, dir string) {
				merged(t, f, dir)
				f.prAt("proj-1", 2, prMerged, strings.Repeat("1", 40))
			},
			verdict: VerdictYes, listed: []string{"1 merged", "2 merged"},
		},
		{
			name:    "none",
			arrange: func(t *testing.T, _ *fixture, dir string) { push(t, dir) },
			verdict: VerdictNo, rule: RuleNoPR, listed: []string{},
		},
		{
			name: "pull requests cannot be read",
			arrange: func(t *testing.T, f *fixture, dir string) {
				merged(t, f, dir)
				f.store.prErr = errors.New("database is busy")
			},
			verdict: VerdictUnknown, rule: RulePRUnknown, listed: []string{},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			done := f.worktree(t, f.managed("proj-1"), branch)
			f.session("proj-1", done, true)
			commit(t, done, "work.txt")
			tc.arrange(t, f, done)

			got := row(t, f.report(t), "proj-1")
			listed := []string{}
			for _, pr := range got.PullRequests {
				listed = append(listed, fmt.Sprintf("%d %s", pr.Number, pr.State))
			}
			if got.Verdict != tc.verdict || got.Rule != tc.rule || !slices.Equal(listed, tc.listed) {
				t.Fatalf("verdict %s/%s with %v, want %s/%s with %v", got.Verdict, got.Rule, listed, tc.verdict, tc.rule, tc.listed)
			}
			if got.Git.Unpushed != tc.unpushed {
				t.Fatalf("unpushed = %d, want %d", got.Git.Unpushed, tc.unpushed)
			}
		})
	}
}

// A directory AO does not know has no pull requests, so it is never safe.
func TestReportNeverLetsAnUnknownWorktreeGo(t *testing.T) {
	f := newFixture(t)
	extra := f.worktree(t, f.managed("extra"), "extra")

	got := row(t, f.report(t), "extra")
	if got.Known || !f.ranGit(extra) || got.Git.Status != GitClean || got.Verdict != VerdictNo || got.Rule != RuleNoPR {
		t.Fatalf("unknown worktree = %+v", got)
	}
}

// Merged pull requests do not outweigh any other rule.
func TestReportKeepsTheOtherRulesForMergedPullRequests(t *testing.T) {
	f := newFixture(t)
	dirty := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
	f.session("proj-1", dirty, true)
	f.pr(t, "proj-1", 1, prMerged, dirty)
	writeFile(t, filepath.Join(dirty, "new.txt"), 3)

	if got := row(t, f.report(t), "proj-1"); got.Verdict != VerdictNo || got.Rule != RuleUntracked {
		t.Fatalf("dirty worktree with a merged PR = %+v", got)
	}
}
