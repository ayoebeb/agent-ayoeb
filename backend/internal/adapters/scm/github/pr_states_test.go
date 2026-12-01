package github

import (
	"context"
	"net/http"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestListAllPRsByRepoTellsMergedFromClosed(t *testing.T) {
	fake := newFakeGH(t)
	fake.on(http.MethodGet, "/repos/o/r/pulls", func(w http.ResponseWriter, r *http.Request) {
		if got := r.URL.Query().Get("state"); got != "all" {
			t.Errorf("state = %q, want all", got)
		}
		_, _ = w.Write([]byte(`[
			{"number":1,"state":"closed","merged_at":"2026-11-01T10:00:00Z","head":{"ref":"a"}},
			{"number":2,"state":"closed","merged_at":null,"head":{"ref":"b"}},
			{"number":3,"state":"open","head":{"ref":"c"}}]`))
	})
	prs, err := newProviderForTest(t, fake).ListAllPRsByRepo(context.Background(), ports.SCMRepo{Owner: "o", Name: "r"})
	if err != nil {
		t.Fatal(err)
	}
	if len(prs) != 3 || !prs[0].Merged || prs[0].Closed || prs[1].Merged || !prs[1].Closed || prs[2].Merged || prs[2].Closed {
		t.Fatalf("prs = %+v", prs)
	}
}
