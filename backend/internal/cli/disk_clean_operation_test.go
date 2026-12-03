package cli

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
)

// serveCleanup is a daemon on which another client's operation is always the
// latest one. onPoll runs on each poll of this command's own operation.
func serveCleanup(t *testing.T, own string, onPoll func()) func() []string {
	t.Helper()
	cfg := setConfigEnv(t)
	var mu sync.Mutex
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The CLI's own usage ping is not part of the cleanup.
		if strings.HasPrefix(r.URL.Path, "/api/v1/disk-cleanup") {
			mu.Lock()
			requests = append(requests, r.Method+" "+strings.TrimPrefix(r.URL.RequestURI(), "/api/v1/"))
			mu.Unlock()
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost:
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"operationId":"op-mine","running":true,"phase":"applying"}`)
		case r.URL.Query().Get("operation") != "op-mine":
			_, _ = io.WriteString(w, `{"operationId":"op-other","running":false,"result":{"planId":"theirs","outcomes":[],"logPath":"/theirs"}}`)
		default:
			if r.Method == http.MethodGet && onPoll != nil {
				onPoll()
			}
			_, _ = io.WriteString(w, own)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	return func() []string {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(requests)
	}
}

func TestDiskCleanApplyReadsItsOwnOperation(t *testing.T) {
	requests := serveCleanup(t, `{"operationId":"op-mine","running":false,"result":{"planId":"abc","freedBytes":2000000,"outcomes":[],"logPath":"/mine"}}`, nil)
	out, _, err := executeCLI(t, autopilotAlive, "disk", "clean", "--apply", "abc")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "/mine") || strings.Contains(out, "/theirs") {
		t.Fatalf("output:\n%s", out)
	}
	want := []string{"POST disk-cleanup/apply", "GET disk-cleanup?operation=op-mine"}
	if got := requests(); !slices.Equal(got, want) {
		t.Fatalf("requests = %v, want %v", got, want)
	}
}

func TestDiskCleanInterruptCancelsOnlyItsOwnOperation(t *testing.T) {
	ctx, interrupt := context.WithCancel(context.Background())
	defer interrupt()
	requests := serveCleanup(t, `{"operationId":"op-mine","running":true,"phase":"applying"}`, interrupt)
	var out, errOut bytes.Buffer
	deps := autopilotAlive
	deps.Out, deps.Err = &out, &errOut
	cmd := NewRootCommand(deps)
	cmd.SetArgs([]string{"disk", "clean", "--apply", "abc"})
	if err := cmd.ExecuteContext(ctx); err == nil {
		t.Fatal("an interrupted cleanup succeeded")
	}
	got := requests()
	if len(got) == 0 || got[len(got)-1] != "DELETE disk-cleanup?operation=op-mine" {
		t.Fatalf("requests = %v", got)
	}
	for _, request := range got {
		if request == "DELETE disk-cleanup" || request == "GET disk-cleanup" {
			t.Fatalf("unaddressed request in %v", got)
		}
	}
}
