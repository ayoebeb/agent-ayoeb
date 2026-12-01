package disk

import (
	"cmp"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Pull request states as the report names them.
const (
	prMerged = "merged"
	prOpen   = "open"
	prClosed = "closed"
)

// storedPulls sums up a session's pull requests as AO last saw them. Only when
// every one is merged is the status merged; closed without merge is not. heads
// are the head commits of the merged ones.
func storedPulls(recorded []domain.PullRequest) (prs []PullRequestState, status PRStatus, heads []string) {
	prs, status = make([]PullRequestState, 0, len(recorded)), PRNone
	if len(recorded) > 0 {
		status = PRMerged
	}
	for _, pr := range recorded {
		state := prOpen
		switch {
		case pr.Merged:
			state = prMerged
			heads = append(heads, pr.HeadSHA)
		case pr.Closed:
			state = prClosed
		}
		if state != prMerged {
			status = PRNotMerged
		}
		prs = append(prs, PullRequestState{Number: pr.Number, URL: pr.URL, State: state})
	}
	slices.SortFunc(prs, func(a, b PullRequestState) int {
		return cmp.Or(cmp.Compare(a.Number, b.Number), strings.Compare(a.URL, b.URL))
	})
	return prs, status, heads
}
