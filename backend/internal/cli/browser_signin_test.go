package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// signInServer answers `sign-in` commands with the given results in order and
// records every request body it saw.
func signInServer(t *testing.T, results []string, bodies *[]browserCommandRequestDTO) *httptest.Server {
	t.Helper()
	next := 0
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/browser/commands" {
			http.NotFound(w, r)
			return
		}
		var body browserCommandRequestDTO
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode command: %v", err)
		}
		*bodies = append(*bodies, body)
		result := results[len(results)-1]
		if next < len(results) {
			result = results[next]
			next++
		}
		_, _ = io.WriteString(w, `{"requestId":"r1","sessionId":"ao-1","action":"sign-in","result":`+result+`}`)
	}))
}

func TestBrowserSignInPollsUntilTheOwnerAnswersAndPrintsOnlyTheOutcome(t *testing.T) {
	setBrowserIdentity(t)
	cfg := setConfigEnv(t)
	var bodies []browserCommandRequestDTO
	srv := signInServer(t, []string{`{"pending":true}`, `{"pending":true}`, `{"outcome":"signed_in"}`}, &bodies)
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)

	stdout, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "browser", "sign-in")
	if err != nil {
		t.Fatalf("sign-in: %v", err)
	}
	if !strings.HasPrefix(stdout, "signed_in\n") {
		t.Fatalf("stdout = %q, want the outcome first", stdout)
	}
	if len(bodies) != 3 {
		t.Fatalf("requests = %d, want 3 (two polls and the answer)", len(bodies))
	}
	for _, body := range bodies {
		if body.Action != "sign-in" {
			t.Fatalf("action = %q", body.Action)
		}
		// Nothing but refs and a wait time ever travels to the daemon.
		for key := range body.Args {
			if key != "waitMs" {
				t.Fatalf("unexpected argument %q sent to the daemon", key)
			}
		}
	}
}

func TestBrowserSignInSendsOnlyTheRefsTheAgentGave(t *testing.T) {
	setBrowserIdentity(t)
	cfg := setConfigEnv(t)
	var bodies []browserCommandRequestDTO
	srv := signInServer(t, []string{`{"outcome":"signed_in"}`}, &bodies)
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "browser", "sign-in",
		"--user-ref", "e3", "--password-ref", "e4", "--submit-ref", "e5")
	if err != nil {
		t.Fatalf("sign-in: %v", err)
	}
	args := bodies[0].Args
	for key, want := range map[string]string{"userRef": "e3", "passwordRef": "e4", "submitRef": "e5"} {
		if got, _ := args[key].(string); got != want {
			t.Fatalf("%s = %q, want %q", key, got, want)
		}
	}
}

func TestBrowserSignInExitsWithAnErrorUnlessSignedIn(t *testing.T) {
	for _, outcome := range []string{"declined", "wrong_password", "needs_code", "needs_browser", "timeout"} {
		t.Run(outcome, func(t *testing.T) {
			setBrowserIdentity(t)
			cfg := setConfigEnv(t)
			var bodies []browserCommandRequestDTO
			srv := signInServer(t, []string{`{"outcome":"` + outcome + `"}`}, &bodies)
			defer srv.Close()
			writeRunFileFor(t, cfg, srv)

			stdout, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "browser", "sign-in", "--json")
			if err == nil {
				t.Fatalf("%s must be an error exit", outcome)
			}
			if !strings.Contains(stdout, `"outcome": "`+outcome+`"`) && !strings.Contains(stdout, `"outcome":"`+outcome+`"`) {
				t.Fatalf("stdout = %q, want the outcome", stdout)
			}
		})
	}
}

func TestBrowserSignInRefusesAnUnknownResultFromTheDesktopApp(t *testing.T) {
	setBrowserIdentity(t)
	cfg := setConfigEnv(t)
	var bodies []browserCommandRequestDTO
	// A result that is not one of the known outcomes is never passed on.
	srv := signInServer(t, []string{`{"outcome":"password is hunter2"}`}, &bodies)
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)

	stdout, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "browser", "sign-in")
	if err == nil || strings.Contains(stdout, "hunter2") || strings.Contains(err.Error(), "hunter2") {
		t.Fatalf("stdout=%q err=%v: an unknown result must be refused and not echoed", stdout, err)
	}
}

func TestBrowserSignInTimeoutFlagIsValidated(t *testing.T) {
	setBrowserIdentity(t)
	cfg := setConfigEnv(t)
	var bodies []browserCommandRequestDTO
	srv := signInServer(t, []string{`{"outcome":"signed_in"}`}, &bodies)
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "browser", "sign-in", "--timeout", "1")
	if err == nil || !strings.Contains(err.Error(), "--timeout") {
		t.Fatalf("err = %v, want a --timeout usage error", err)
	}
	if len(bodies) != 0 {
		t.Fatal("no request may be sent for invalid flags")
	}
}
