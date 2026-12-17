package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestStandValidation(t *testing.T) {
	set := func(extra ...string) []string {
		return append([]string{"stand", "set", "--id", "x", "--group", "you", "--title", "T"}, extra...)
	}
	tests := []struct {
		name string
		env  string
		args []string
	}{
		{"set without id", "mer-orchestrator-1", []string{"stand", "set", "--group", "you", "--title", "T"}},
		{"set without title", "mer-orchestrator-1", []string{"stand", "set", "--id", "x", "--group", "you"}},
		{"set with a bad group", "mer-orchestrator-1", []string{"stand", "set", "--id", "x", "--group", "me", "--title", "T"}},
		{"unknown option marker", "mer-orchestrator-1", set("--option", "Yes|default")},
		{"empty option", "mer-orchestrator-1", set("--option", "|recommended")},
		{"set without session", "", set()},
		{"rm without id", "mer-orchestrator-1", []string{"stand", "rm"}},
		{"rm without session", "", []string{"stand", "rm", "--id", "x"}},
		{"positional text", "mer-orchestrator-1", []string{"stand", "ls", "extra"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", tc.env)
			_, _, err := executeCLI(t, Deps{}, tc.args...)
			if err == nil || ExitCode(err) != 2 {
				t.Fatalf("err=%v exit=%d, want a usage error", err, ExitCode(err))
			}
		})
	}
}

// standServer records one request and answers it with body.
func standServer(t *testing.T, status int, body string) (requests *[]string, payload *[]byte) {
	t.Helper()
	cfg := setConfigEnv(t)
	requests, payload = &[]string{}, &[]byte{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The CLI counts its own invocation on a separate route.
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			return
		}
		*requests = append(*requests, r.Method+" "+r.URL.RequestURI())
		*payload, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	return requests, payload
}

func standRun(t *testing.T, args ...string) (string, error) {
	t.Helper()
	stdout, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
	return stdout, err
}

func TestStandSetSendsTheItem(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "mer-orchestrator-1")
	requests, payload := standServer(t, http.StatusOK, `{"outcome":"created","item":{"id":"merge-42"}}`)

	stdout, err := standRun(t, "stand", "set", "--id", "merge-42", "--group", "you", "--title", "Merge?",
		"--detail", "CI is green", "--option", "Merge now|recommended", "--option", "Wait, ask me | recommended ",
		"--command", "gh pr view 42", "--link", "https://github.com/o/r/pull/42", "--confirm")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(*requests, []string{"PUT /api/v1/stand/sessions/mer-orchestrator-1/items/merge-42"}) {
		t.Fatalf("requests = %v", *requests)
	}
	var got standSetRequest
	if err := json.Unmarshal(*payload, &got); err != nil {
		t.Fatal(err)
	}
	wantOptions := []standOption{{Label: "Merge now", Recommended: true}, {Label: "Wait, ask me", Recommended: true}}
	if got.Group != "you" || got.Title != "Merge?" || got.Detail != "CI is green" || !got.Confirm ||
		got.Command != "gh pr view 42" || got.Link != "https://github.com/o/r/pull/42" || !slices.Equal(got.Options, wantOptions) {
		t.Fatalf("payload = %+v", got)
	}
	if !strings.Contains(stdout, `Added "merge-42" under "Waiting on the user".`) {
		t.Fatalf("stdout = %q", stdout)
	}
}

func TestStandSetSendsCategoryAndDue(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "mer-orchestrator-1")
	_, payload := standServer(t, 200, `{"outcome":"created","item":{}}`)
	if _, err := standRun(t, "stand", "set", "--id", "plan", "--group", "you", "--title", "Cancel the plan",
		"--category", "later", "--due", "2027-03-15"); err != nil {
		t.Fatal(err)
	}
	var got standSetRequest
	if err := json.Unmarshal(*payload, &got); err != nil {
		t.Fatal(err)
	}
	if got.Category != "later" || got.Due != "2027-03-15" {
		t.Fatalf("category %q due %q, want later 2027-03-15", got.Category, got.Due)
	}
}

func TestStandSetRefusesBadCategoryAndDue(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "mer-orchestrator-1")
	for name, args := range map[string][]string{
		"unknown category":   {"--group", "you", "--category", "urgent"},
		"category on others": {"--group", "others", "--category", "info"},
		"due on others":      {"--group", "others", "--due", "2027-03-15"},
		"not a date":         {"--group", "you", "--due", "next week"},
		"impossible date":    {"--group", "you", "--due", "2027-02-31"},
	} {
		t.Run(name, func(t *testing.T) {
			_, _, err := executeCLI(t, Deps{}, append([]string{"stand", "set", "--id", "x", "--title", "X"}, args...)...)
			if ExitCode(err) != 2 {
				t.Fatalf("err=%v exit=%d, want a usage error", err, ExitCode(err))
			}
		})
	}
}

func TestStandSetReportsAnAnsweredItemAndDaemonErrors(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "mer-orchestrator-1")
	standServer(t, http.StatusOK, `{"outcome":"unchanged","item":{"id":"x","answer":"Wait"}}`)
	stdout, err := standRun(t, "stand", "set", "--id", "x", "--group", "you", "--title", "T")
	if err != nil || !strings.Contains(stdout, `already answered "x" with "Wait"`) {
		t.Fatalf("stdout = %q err = %v", stdout, err)
	}

	standServer(t, http.StatusBadRequest, `{"error":"bad_request","code":"STAND_LINK_INVALID","message":"The link must be an http, https or ao:// address"}`)
	_, err = standRun(t, "stand", "set", "--id", "x", "--group", "you", "--title", "T", "--link", "file:///x")
	if err == nil || ExitCode(err) != 1 || !strings.Contains(err.Error(), "STAND_LINK_INVALID") {
		t.Fatalf("err = %v exit = %d", err, ExitCode(err))
	}
}

func TestStandRemoveAndList(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "mer-orchestrator-1")
	requests, _ := standServer(t, http.StatusOK, `{"removed":true}`)
	stdout, err := standRun(t, "stand", "rm", "--id", "merge-42")
	if err != nil || !strings.Contains(stdout, `Removed "merge-42".`) {
		t.Fatalf("stdout = %q err = %v", stdout, err)
	}
	if !slices.Equal(*requests, []string{"DELETE /api/v1/stand/sessions/mer-orchestrator-1/items/merge-42"}) {
		t.Fatalf("requests = %v", *requests)
	}

	listing := `{"items":[{"id":"merge-42","group":"you","title":"Merge?","projectName":"Mer","answer":"Wait"}],
		"auto":[{"kind":"worker","group":"others","title":"Fix login","status":"ci_failed","sessionId":"mer-2","review":"paused",
		"pr":{"number":12,"ci":"failing","review":"changes_requested"}}]}`
	requests, _ = standServer(t, http.StatusOK, listing)
	stdout, err = standRun(t, "stand", "ls")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"Waiting on the user\n  merge-42  Merge?  [answered: Wait]  · Mer",
		"Running or waiting on others\n  (auto) Fix login: ci failed · PR #12 CI failing review changes requested · AO review paused  [mer-2]",
	} {
		if !strings.Contains(stdout, want) {
			t.Fatalf("stdout = %q, want %q", stdout, want)
		}
	}
	if _, err := standRun(t, "stand", "ls", "--all", "--json"); err != nil {
		t.Fatal(err)
	}
	want := []string{"GET /api/v1/stand?sessionId=mer-orchestrator-1", "GET /api/v1/stand"}
	if !slices.Equal(*requests, want) {
		t.Fatalf("requests = %v, want %v", *requests, want)
	}
}
