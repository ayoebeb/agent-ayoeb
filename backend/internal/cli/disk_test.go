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
		"pullRequests":[{"number":5,"state":"merged"},{"number":7,"state":"open"},{"number":9,"state":"closed"}]},
		{"projectId":"api","name":"api-3","bytes":1200000000,"known":true,"sessionId":"api-3","sessionState":"terminated","git":{"status":"clean"},"verdict":"no","rule":"package_files","packageFiles":4},
		{"projectId":"api","name":"api-4","bytes":300000000,"known":true,"sessionId":"api-4","sessionState":"terminated","git":{"status":"clean"},"verdict":"no","rule":"package_files","packageFiles":1}
	],"totals":{"worktrees":3},"caches":[{"key":"npm","path":"/c/npm","bytes":3000000}],"temp":[],"data":[],"warnings":[]}}`

	for _, tc := range []struct {
		name      string
		args      []string
		want      []string
		notWanted []string
		posts     int
	}{
		{name: "cached", args: []string{"disk"}, want: []string{"web-1-fix", "unknown to AO (probably web-1, terminated)",
			"unknown: could not tell if it was pushed", "no: an agent is running", "no: PR not merged (#7 open, #9 closed)", "2.00 GB", "npm",
			"no: only package-shipped settings files in node_modules (4)", "By reason",
			"no: only package-shipped settings files in node_modules  1.50 GB  2 worktrees", "may go  ", "1 worktree\n"}},
		{name: "one project", args: []string{"disk", "--project", "api"}, want: []string{"api-1", "api-2", "4 worktrees, 1.50 GB"}, notWanted: []string{"web-1", "npm"}},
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

// The daemon keeps the previous report beside a failed or cancelled run; a
// refresh must not pass that off as its result.
func TestDiskRefreshReportsHowItsRunEnded(t *testing.T) {
	const old = `"report":{"generatedAt":"2026-12-01T10:00:00Z","worktrees":[{"name":"stale-row"}]}`
	for _, tc := range []struct{ name, ended, want string }{
		{name: "failed", ended: `{"running":false,"error":"database is locked",` + old + `}`, want: "database is locked"},
		{name: "cancelled", ended: `{"running":false,` + old + `}`, want: "cancelled"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			var posted bool
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case strings.HasPrefix(r.URL.Path, "/internal/"):
				case r.Method == http.MethodPost:
					posted = true
					w.WriteHeader(http.StatusAccepted)
					_, _ = io.WriteString(w, `{"running":true,"startedAt":"2026-12-01T11:00:00Z",`+old+`}`)
				case posted:
					_, _ = io.WriteString(w, tc.ended)
				default:
					_, _ = io.WriteString(w, `{"running":false,`+old+`}`)
				}
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "disk", "--refresh")
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want it to say %q", err, tc.want)
			}
			if strings.Contains(out, "stale-row") {
				t.Fatalf("printed the old report:\n%s", out)
			}
		})
	}
}

// An error left by an earlier run is not the new run's, even though the later
// answers omit the field.
func TestDiskRefreshSucceedsAfterAnEarlierFailure(t *testing.T) {
	cfg := setConfigEnv(t)
	var posted bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasPrefix(r.URL.Path, "/internal/"):
		case r.Method == http.MethodPost:
			posted = true
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"running":true,"startedAt":"2026-12-01T11:00:00Z"}`)
		case posted:
			_, _ = io.WriteString(w, `{"running":false,"report":{"generatedAt":"2026-12-01T11:05:00Z","worktrees":[{"name":"fresh-row"}]}}`)
		default:
			_, _ = io.WriteString(w, `{"running":false,"error":"old failure"}`)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "disk", "--refresh")
	if err != nil || !strings.Contains(out, "fresh-row") {
		t.Fatalf("err = %v, out:\n%s", err, out)
	}
}
