package cli

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDiskShowsTheCachedReportAndMeasuresOnlyWhenAsked(t *testing.T) {
	const report = `{"running":false,"report":{"generatedAt":"2026-12-01T10:00:00Z","worktrees":[
		{"projectId":"web","name":"web-1","bytes":2000000000,"rebuildableBytes":1500000000,"known":true,"sessionId":"web-1","sessionState":"terminated","git":{"status":"clean"},"verdict":"yes"},
		{"projectId":"web","name":"web-1-fix","bytes":500,"known":false,"ownerSessionId":"web-1","ownerState":"terminated","git":{"status":"clean","unpushedUnknown":true},"verdict":"unknown","rule":"remote_unknown"},
		{"projectId":"api","name":"api-1","bytes":7,"known":true,"sessionId":"api-1","sessionState":"idle","git":{"status":"dirty","changed":2},"verdict":"no","rule":"live_agent"},
		{"projectId":"api","name":"api-2","bytes":8,"known":true,"sessionId":"api-2","sessionState":"terminated","git":{"status":"clean"},"verdict":"no","rule":"pr_not_merged",
		"pullRequests":[{"number":5,"state":"merged"},{"number":7,"state":"open"},{"number":9,"state":"closed"}]}
	],"totals":{"worktrees":3},"caches":[{"key":"npm","path":"/c/npm","bytes":3000000}],"temp":[],"data":[],"warnings":[]}}`

	for _, tc := range []struct {
		name      string
		args      []string
		want      []string
		notWanted []string
		posts     int
	}{
		{name: "cached", args: []string{"disk"}, want: []string{"web-1-fix", "unknown to AO (probably web-1, terminated)",
			"unknown: remote could not be asked", "no: an agent is running", "no: PR not merged (#7 open, #9 closed)", "2.00 GB", "npm"}},
		{name: "one project", args: []string{"disk", "--project", "api"}, want: []string{"api-1", "api-2", "2 worktrees"}, notWanted: []string{"web-1", "npm"}},
		{name: "json", args: []string{"disk", "--json", "-p", "web"}, want: []string{`"name": "web-1-fix"`}, notWanted: []string{"api-1"}},
		{name: "refresh", args: []string{"disk", "--refresh"}, want: []string{"web-1"}, posts: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			var posts int
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if strings.HasPrefix(r.URL.Path, "/internal/") {
					return // CLI telemetry
				}
				if r.URL.Path != "/api/v1/disk-report" || r.Method == http.MethodDelete {
					t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
				}
				if r.Method == http.MethodPost {
					posts++
					w.WriteHeader(http.StatusAccepted)
				}
				_, _ = io.WriteString(w, report)
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, tc.args...)
			if err != nil {
				t.Fatalf("%v\n%s", err, errOut)
			}
			for _, want := range tc.want {
				if !strings.Contains(out, want) {
					t.Errorf("output misses %q:\n%s", want, out)
				}
			}
			for _, unwanted := range tc.notWanted {
				if strings.Contains(out, unwanted) {
					t.Errorf("output has %q:\n%s", unwanted, out)
				}
			}
			if posts != tc.posts {
				t.Errorf("posts = %d, want %d", posts, tc.posts)
			}
		})
	}
}
