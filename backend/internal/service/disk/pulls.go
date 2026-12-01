package disk

import (
	"cmp"
	"context"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// PullRequestSource asks GitHub about a repository's pull requests.
type PullRequestSource interface {
	ParseRepository(remote string) (ports.SCMRepo, bool)
	ListAllPRsByRepo(ctx context.Context, repo ports.SCMRepo) ([]ports.SCMPRObservation, error)
}

// pullsTimeout bounds one repository's listing, so an unreachable GitHub ends
// as unknown.
const pullsTimeout = time.Minute

// Pull request states as the report names them.
const (
	prMerged  = "merged"
	prOpen    = "open"
	prClosed  = "closed"
	prUnknown = "unknown"
)

// repoBranches is one repository of a worktree and the branches whose pull
// requests are the worktree's.
type repoBranches struct {
	remote   string
	branches []string
}

type repoPulls struct {
	prs []ports.SCMPRObservation
	err error
}

// pullReader lists each repository once per report.
type pullReader struct {
	source PullRequestSource
	cache  map[string]repoPulls
}

func newPullReader(source PullRequestSource) *pullReader {
	return &pullReader{source: source, cache: map[string]repoPulls{}}
}

func repoName(repo ports.SCMRepo) string { return repo.Owner + "/" + repo.Name }

// list returns the repository's pull requests; ok is false when GitHub could
// not be asked.
func (r *pullReader) list(ctx context.Context, remote string) (repo ports.SCMRepo, prs []ports.SCMPRObservation, ok bool) {
	if r.source == nil || remote == "" {
		return repo, nil, false
	}
	repo, parsed := r.source.ParseRepository(remote)
	if !parsed {
		return repo, nil, false
	}
	key := strings.ToLower(repo.Host + "/" + repoName(repo))
	cached, found := r.cache[key]
	if !found {
		bounded, cancel := context.WithTimeout(ctx, pullsTimeout)
		defer cancel()
		cached.prs, cached.err = r.source.ListAllPRsByRepo(bounded, repo)
		if ctx.Err() == nil {
			r.cache[key] = cached
		}
	}
	return repo, cached.prs, cached.err == nil
}

func prState(pr ports.SCMPRObservation) string {
	switch {
	case pr.Merged:
		return prMerged
	case pr.Closed:
		return prClosed
	}
	return prOpen
}

// check finds a worktree's pull requests: those AO recorded for its session and
// those whose head is one of its branches. All of them must be merged.
func (r *pullReader) check(ctx context.Context, recorded []domain.PullRequest, repos []repoBranches) ([]PullRequestState, PRStatus) {
	found := map[string]PullRequestState{}
	unknown := false
	add := func(repo ports.SCMRepo, number int, url, state string) {
		found[strings.ToLower(repoName(repo))+"#"+strconv.Itoa(number)] = PullRequestState{Number: number, URL: url, State: state}
	}
	for _, pr := range recorded {
		// https://github.com/owner/repo/pull/12
		remote, _, isPull := strings.Cut(pr.URL, "/pull/")
		if !isPull {
			remote = ""
		}
		repo, listed, ok := r.list(ctx, remote)
		state := prUnknown
		if ok {
			if i := slices.IndexFunc(listed, func(o ports.SCMPRObservation) bool { return o.Number == pr.Number }); i >= 0 {
				state = prState(listed[i])
			}
		}
		unknown = unknown || state == prUnknown
		if repo.Name == "" {
			repo.Name = pr.URL // keeps an unreadable one apart
		}
		add(repo, pr.Number, pr.URL, state)
	}
	if len(repos) == 0 {
		unknown = true
	}
	for _, branch := range repos {
		repo, listed, ok := r.list(ctx, branch.remote)
		if !ok {
			unknown = true
			continue
		}
		for _, pr := range listed {
			// A fork's branch of the same name is someone else's work.
			if slices.Contains(branch.branches, pr.SourceBranch) && strings.EqualFold(pr.HeadRepo, repoName(repo)) {
				add(repo, pr.Number, pr.URL, prState(pr))
			}
		}
	}

	prs := make([]PullRequestState, 0, len(found))
	notMerged := false
	for _, pr := range found {
		prs = append(prs, pr)
		notMerged = notMerged || pr.State == prOpen || pr.State == prClosed
	}
	slices.SortFunc(prs, func(a, b PullRequestState) int {
		return cmp.Or(cmp.Compare(a.Number, b.Number), strings.Compare(a.URL, b.URL))
	})
	switch {
	case notMerged:
		return prs, PRNotMerged
	case unknown:
		return prs, PRUnknown
	case len(prs) == 0:
		return prs, PRNone
	}
	return prs, PRMerged
}
