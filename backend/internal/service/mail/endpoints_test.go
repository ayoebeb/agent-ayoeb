//go:build !mailfake

package mail

import "testing"

// A shipped build talks to Google and to nobody else, whatever the environment or a
// setting says: the variable the test build reads does nothing here.
func TestAShippedBuildCannotBePointedAtAnotherServer(t *testing.T) {
	t.Setenv("AO_MAIL_FAKE_GOOGLE", "http://127.0.0.1:9")
	if got := BuildEndpoints(); got != GoogleEndpoints {
		t.Fatalf("endpoints = %+v, want Google's own", got)
	}
	for _, addr := range []string{GoogleEndpoints.Auth, GoogleEndpoints.Token, GoogleEndpoints.Revoke, GoogleEndpoints.Gmail} {
		if len(addr) < 8 || addr[:8] != "https://" {
			t.Fatalf("a Google address must be https: %q", addr)
		}
	}
}
