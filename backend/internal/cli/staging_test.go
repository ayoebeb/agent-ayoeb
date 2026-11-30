package cli

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestStagingCommandsCallTheProjectRoutes(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	t.Setenv("AO_BROWSER_CAPABILITY", "")
	// A terminal tab's preview credential grants nothing and is never sent.
	t.Setenv("AO_PREVIEW_CAPABILITY", "shell-token")
	var calls, credentials []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/staging/") {
			credentials = append(credentials, r.Header.Get(browserCapabilityHeader)+"|"+r.Header.Get(previewCapabilityHeader))
		}
		calls = append(calls, r.Method+" "+r.URL.Path+" "+strings.TrimSpace(string(body)))
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/projects/web":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"web"}}`)
		case "/api/v1/projects/web/staging/sync":
			_, _ = io.WriteString(w, `{"branch":"ao/staging","workspace":"/w","repos":[{"path":"","base":"main","head":"0123456789ab","merged":[{"source":"worker web-2","result":"merged"}]}],"warnings":["careful"]}`)
		case "/api/v1/projects/web/staging/start":
			_, _ = io.WriteString(w, `{"state":"ready","configuration":"web","url":"http://127.0.0.1:4100","logs":[]}`)
		default:
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"error":"conflict","code":"STAGING_NO_ORCHESTRATOR","message":"start the orchestrator first"}`)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	out, errOut, err := executeCLI(t, deps, "staging", "sync", "--project", "web", "--worker", "web-2", "--pr", "7", "--fresh")
	if err != nil {
		t.Fatalf("sync: %v\n%s", err, errOut)
	}
	for _, want := range []string{"merged: worker web-2", "ao/staging is at 012345678", "warning: careful"} {
		if !strings.Contains(out, want) {
			t.Fatalf("sync output missing %q: %s", want, out)
		}
	}
	if want := `POST /api/v1/projects/web/staging/sync {"workers":["web-2"],"prs":[7],"fresh":true}`; calls[len(calls)-1] != want {
		t.Fatalf("call = %q, want %q", calls[len(calls)-1], want)
	}
	out, errOut, err = executeCLI(t, deps, "staging", "start", "web", "-p", "web")
	if err != nil || !strings.Contains(out, "ready web http://127.0.0.1:4100") {
		t.Fatalf("start: %v %s %s", err, out, errOut)
	}
	if _, _, err = executeCLI(t, deps, "staging", "status", "-p", "web"); err == nil || !strings.Contains(err.Error(), "start the orchestrator first") {
		t.Fatalf("status error = %v", err)
	}
	if got := strings.Join(credentials, ","); got != "|,|" {
		t.Fatalf("a shell without an agent credential sends none: %v", got)
	}
	t.Setenv("AO_BROWSER_CAPABILITY", "agent-token")
	if _, _, err = executeCLI(t, deps, "staging", "start", "-p", "web"); err != nil || credentials[len(credentials)-1] != "agent-token|" {
		t.Fatalf("an agent sends its own credential: %v %v", err, credentials)
	}
	if _, _, err = executeCLI(t, deps, "staging", "sync", "-p", "web", "--pr", "0"); ExitCode(err) != 2 {
		t.Fatalf("bad PR number should be a usage error, got %v", err)
	}
}
