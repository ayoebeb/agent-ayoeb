package disk

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// fakeGitHub answers for one repository, whatever the remote looks like.
type fakeGitHub struct {
	prs   []ports.SCMPRObservation
	err   error
	lists int
}

func (f *fakeGitHub) ParseRepository(string) (ports.SCMRepo, bool) {
	return ports.SCMRepo{Host: "github.com", Owner: "o", Name: "r"}, true
}

func (f *fakeGitHub) ListAllPRsByRepo(context.Context, ports.SCMRepo) ([]ports.SCMPRObservation, error) {
	f.lists++
	return f.prs, f.err
}

func pull(number int, branch, state string) ports.SCMPRObservation {
	return ports.SCMPRObservation{
		Number: number, SourceBranch: branch, HeadRepo: "o/r",
		Merged: state == prMerged, Closed: state == prClosed,
		URL: fmt.Sprintf("https://github.com/o/r/pull/%d", number),
	}
}

// A worktree may go only when every pull request of its session is merged.
func TestReportLetsAWorktreeGoOnlyWhenEveryPullRequestIsMerged(t *testing.T) {
	const branch = "ao/proj-1/root"
	recorded := func(number int) domain.PullRequest {
		return domain.PullRequest{Number: number, URL: fmt.Sprintf("https://github.com/o/r/pull/%d", number)}
	}
	fork := pull(9, branch, prOpen)
	fork.HeadRepo = "someone/r"

	for _, tc := range []struct {
		name     string
		prs      []ports.SCMPRObservation
		err      error
		recorded []domain.PullRequest
		verdict  Verdict
		rule     Rule
		listed   []string
	}{
		{name: "merged", prs: []ports.SCMPRObservation{pull(1, branch, prMerged), fork}, verdict: VerdictYes, listed: []string{"1 merged"}},
		{name: "open", prs: []ports.SCMPRObservation{pull(1, branch, prOpen)}, verdict: VerdictNo, rule: RulePRNotMerged, listed: []string{"1 open"}},
		{name: "closed without merge", prs: []ports.SCMPRObservation{pull(1, branch, prClosed)}, verdict: VerdictNo, rule: RulePRNotMerged, listed: []string{"1 closed"}},
		{name: "none", prs: []ports.SCMPRObservation{pull(1, "someone-else", prMerged)}, verdict: VerdictNo, rule: RuleNoPR, listed: []string{}},
		{
			name: "several, one still open", prs: []ports.SCMPRObservation{pull(1, branch, prMerged), pull(2, "ao/proj-1/second", prOpen)},
			recorded: []domain.PullRequest{recorded(1), recorded(2)}, verdict: VerdictNo, rule: RulePRNotMerged, listed: []string{"1 merged", "2 open"},
		},
		{
			name: "several, all merged", prs: []ports.SCMPRObservation{pull(1, branch, prMerged), pull(2, "ao/proj-1/second", prMerged)},
			recorded: []domain.PullRequest{recorded(1), recorded(2)}, verdict: VerdictYes, listed: []string{"1 merged", "2 merged"},
		},
		{
			name: "a recorded one GitHub does not list", prs: []ports.SCMPRObservation{pull(1, branch, prMerged)},
			recorded: []domain.PullRequest{recorded(7)}, verdict: VerdictUnknown, rule: RulePRUnknown, listed: []string{"1 merged", "7 unknown"},
		},
		{name: "offline", err: errors.New("offline"), recorded: []domain.PullRequest{recorded(1)}, verdict: VerdictUnknown, rule: RulePRUnknown, listed: []string{"1 unknown"}},
		{name: "offline with nothing recorded", err: errors.New("offline"), verdict: VerdictUnknown, rule: RulePRUnknown, listed: []string{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			done := f.worktree(t, f.managed("proj-1"), branch)
			f.session("proj-1", done, true)
			f.store.prs = map[domain.SessionID][]domain.PullRequest{"proj-1": tc.recorded}
			f.github = &fakeGitHub{prs: tc.prs, err: tc.err}

			got := row(t, f.report(t), "proj-1")
			listed := []string{}
			for _, pr := range got.PullRequests {
				listed = append(listed, fmt.Sprintf("%d %s", pr.Number, pr.State))
			}
			if got.Verdict != tc.verdict || got.Rule != tc.rule || !slices.Equal(listed, tc.listed) {
				t.Fatalf("verdict %s/%s with %v, want %s/%s with %v", got.Verdict, got.Rule, listed, tc.verdict, tc.rule, tc.listed)
			}
		})
	}
}

func TestReportMatchesAnUnknownWorktreeByBranchAndListsARepositoryOnce(t *testing.T) {
	f := newFixture(t)
	f.worktree(t, f.managed("merged-extra"), "extra-merged")
	f.worktree(t, f.managed("open-extra"), "extra-open")
	f.github = &fakeGitHub{prs: []ports.SCMPRObservation{pull(1, "extra-merged", prMerged), pull(2, "extra-open", prOpen)}}

	report := f.report(t)
	if got := row(t, report, "merged-extra"); got.Known || got.Verdict != VerdictYes {
		t.Fatalf("merged unknown worktree = %+v", got)
	}
	if got := row(t, report, "open-extra"); got.Verdict != VerdictNo || got.Rule != RulePRNotMerged {
		t.Fatalf("open unknown worktree = %+v", got)
	}
	if f.github.lists != 1 {
		t.Fatalf("lists = %d, want one per repository", f.github.lists)
	}
}

// Merged pull requests do not outweigh any other rule.
func TestReportKeepsTheOtherRulesForMergedPullRequests(t *testing.T) {
	f := newFixture(t)
	dirty := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
	f.session("proj-1", dirty, true)
	writeFile(t, dirty+"/new.txt", 3)
	f.github = &fakeGitHub{prs: []ports.SCMPRObservation{pull(1, "ao/proj-1/root", prMerged)}}

	if got := row(t, f.report(t), "proj-1"); got.Verdict != VerdictNo || got.Rule != RuleUntracked {
		t.Fatalf("dirty worktree with a merged PR = %+v", got)
	}
}

func TestReportWithoutAGitHubClientNeverSaysYes(t *testing.T) {
	f := newFixture(t)
	done := f.worktree(t, f.managed("proj-1"), "ao/proj-1/root")
	f.session("proj-1", done, true)
	f.github = nil

	if got := row(t, f.report(t), "proj-1"); got.Verdict != VerdictUnknown || got.Rule != RulePRUnknown {
		t.Fatalf("no client = %+v", got)
	}
}
