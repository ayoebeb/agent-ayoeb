package mobilebridge

import (
	"context"
	"errors"
	"strings"
	"testing"
)

type recordingRunner struct {
	calls [][]string
	out   string
	err   error
}

func (r *recordingRunner) run(ctx context.Context, args ...string) ([]byte, error) {
	r.calls = append(r.calls, args)
	return []byte(r.out), r.err
}

// writes are the calls that change the node, not the status reads.
func (r *recordingRunner) writes() []string {
	var out []string
	for _, c := range r.calls {
		if len(c) > 1 && c[1] == "status" {
			continue
		}
		out = append(out, strings.Join(c, " "))
	}
	return out
}

// The owner's PC: 443 belongs to someone else, 8443 is Ayo's bridge by hand.
const serveStatusForeign443JSON = `{
  "TCP": {"443": {"HTTPS": true}, "8443": {"HTTPS": true}},
  "Web": {
    "pc.tail057d04.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:4322"}}},
    "pc.tail057d04.ts.net:8443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3011"}}}
  }
}`

func TestServeEntriesParsesHTTPSPortsAndProxyTargets(t *testing.T) {
	s := &Serve{Run: (&recordingRunner{out: serveStatusForeign443JSON}).run}
	entries, err := s.Entries(context.Background())
	if err != nil {
		t.Fatalf("Entries: %v", err)
	}
	if len(entries) != 2 || entries[0] != (ServeEntry{HTTPSPort: 443, Proxy: 4322}) || entries[1] != (ServeEntry{HTTPSPort: 8443, Proxy: 3011}) {
		t.Fatalf("entries = %+v", entries)
	}
	if got := OwnServePort(entries, 3011); got != 8443 {
		t.Errorf("OwnServePort(3011) = %d, want 8443", got)
	}
	if got := OwnServePort(entries, 54014); got != 0 {
		t.Errorf("OwnServePort(unrelated) = %d, want 0", got)
	}
}

func TestServeEntriesErrorsInsteadOfReportingNothingServed(t *testing.T) {
	for name, r := range map[string]*recordingRunner{
		"cli error": {err: errors.New("exit status 1")},
		"malformed": {out: "not json"},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := (&Serve{Run: r.run}).Entries(context.Background()); err == nil {
				t.Error("Entries returned nil error")
			}
		})
	}
}

func TestServeApplyUses443WhenFree(t *testing.T) {
	r := &recordingRunner{out: `{"TCP":{},"Web":{}}`}
	port, err := (&Serve{Run: r.run}).Apply(context.Background(), 54014)
	if err != nil || port != 443 {
		t.Fatalf("Apply = %d, %v; want 443", port, err)
	}
	if got := r.writes(); len(got) != 1 || got[0] != "serve --bg --https=443 http://127.0.0.1:54014" {
		t.Errorf("writes = %q", got)
	}
}

func TestServeApplyFallsBackTo8443WhenForeignHolds443(t *testing.T) {
	r := &recordingRunner{out: `{"TCP":{"443":{"HTTPS":true}},"Web":{"pc.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:4322"}}}}}`}
	port, err := (&Serve{Run: r.run}).Apply(context.Background(), 3011)
	if err != nil || port != 8443 {
		t.Fatalf("Apply = %d, %v; want 8443", port, err)
	}
	if got := r.writes(); len(got) != 1 || got[0] != "serve --bg --https=8443 http://127.0.0.1:3011" {
		t.Errorf("writes = %q (443 must stay untouched)", got)
	}
}

func TestServeApplyReusesAnEntryThatIsAlreadyOurs(t *testing.T) {
	r := &recordingRunner{out: serveStatusForeign443JSON}
	port, err := (&Serve{Run: r.run}).Apply(context.Background(), 3011)
	if err != nil || port != 8443 {
		t.Fatalf("Apply = %d, %v; want 8443", port, err)
	}
	if got := r.writes(); len(got) != 0 {
		t.Errorf("writes = %q, want none", got)
	}
}

func TestServeApplyFailsWhenBothPortsAreForeign(t *testing.T) {
	r := &recordingRunner{out: serveStatusForeign443JSON}
	_, err := (&Serve{Run: r.run}).Apply(context.Background(), 54014)
	if !errors.Is(err, ErrServePortsBusy) {
		t.Fatalf("Apply error = %v, want ErrServePortsBusy", err)
	}
	if got := r.writes(); len(got) != 0 {
		t.Errorf("writes = %q, want none", got)
	}
}

func TestServeApplyPropagatesError(t *testing.T) {
	r := &recordingRunner{err: errors.New("exit status 1")}
	if _, err := (&Serve{Run: r.run}).Apply(context.Background(), 3011); err == nil {
		t.Error("Apply returned nil, want the CLI error")
	}
}

func TestServeClearTurnsOffOnlyOurEntries(t *testing.T) {
	r := &recordingRunner{out: serveStatusForeign443JSON}
	if err := (&Serve{Run: r.run}).Clear(context.Background(), 3011); err != nil {
		t.Fatalf("Clear: %v", err)
	}
	if got := r.writes(); len(got) != 1 || got[0] != "serve --https=8443 off" {
		t.Errorf("writes = %q, want only 8443 off", got)
	}
}

func TestServeClearLeavesEverythingWhenNothingIsOurs(t *testing.T) {
	r := &recordingRunner{out: serveStatusForeign443JSON}
	if err := (&Serve{Run: r.run}).Clear(context.Background(), 54014); err != nil {
		t.Fatalf("Clear: %v", err)
	}
	if got := r.writes(); len(got) != 0 {
		t.Errorf("writes = %q, want none", got)
	}
}

// When the live serve status cannot be read (error or timeout), Apply and
// Clear must change nothing: they cannot know what is on the node.
func TestServeChangesNothingWhenTheStatusReadFails(t *testing.T) {
	var writes []string
	run := func(ctx context.Context, args ...string) ([]byte, error) {
		if len(args) > 1 && args[1] == "status" {
			return nil, context.DeadlineExceeded
		}
		writes = append(writes, strings.Join(args, " "))
		return nil, nil
	}
	s := &Serve{Run: run}
	if _, err := s.Apply(context.Background(), 3011); err == nil {
		t.Error("Apply returned nil, want an error")
	}
	if err := s.Clear(context.Background(), 3011); err == nil {
		t.Error("Clear returned nil, want an error")
	}
	if len(writes) != 0 {
		t.Errorf("changed the node: %q", writes)
	}
}
