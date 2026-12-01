package github

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// allPRsMaxPages bounds ListAllPRsByRepo to 5000 pull requests.
const allPRsMaxPages = 50

// ListAllPRsByRepo lists every pull request of the repository, open, merged and
// closed. A repository with more than the bound is an error: a partial list
// could hide an unmerged pull request.
func (p *Provider) ListAllPRsByRepo(ctx context.Context, repo ports.SCMRepo) ([]ports.SCMPRObservation, error) {
	const perPage = 100
	out := []ports.SCMPRObservation{}
	for page := 1; page <= allPRsMaxPages; page++ {
		q := url.Values{}
		q.Set("state", "all")
		q.Set("per_page", strconv.Itoa(perPage))
		q.Set("page", strconv.Itoa(page))
		resp, err := p.client.doREST(ctx, http.MethodGet, repoPath(repo.Owner, repo.Name, "pulls"), q, nil)
		if err != nil {
			return nil, err
		}
		var pulls []restListPull
		if err := json.Unmarshal(resp.Body, &pulls); err != nil {
			return nil, fmt.Errorf("github scm: decode PR list: %w", err)
		}
		for _, pull := range pulls {
			out = append(out, restListPullToSCM(pull))
		}
		if len(pulls) < perPage {
			return out, nil
		}
	}
	return nil, errors.New("github scm: too many pull requests to list")
}
