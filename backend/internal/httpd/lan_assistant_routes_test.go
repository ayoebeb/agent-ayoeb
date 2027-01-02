package httpd

import (
	"net/http"
	"testing"
)

// The assistant's own chat reads and writes through /assistant-sessions, which is
// for this computer only. The owner's settings and notes stay reachable by a
// paired phone (behind the same user-client gate as the Stand).
func TestLANAssistantRoutes(t *testing.T) {
	for _, tc := range []struct {
		method, path string
		blocked      bool
	}{
		{http.MethodGet, "/api/v1/assistant-sessions/s1/context", true},
		{http.MethodPut, "/api/v1/assistant-sessions/s1/cards/c1", true},
		{http.MethodDelete, "/api/v1/assistant-sessions/s1/cards/c1", true},
		{http.MethodPost, "/api/v1/assistant-sessions/s1/notes", true},
		{http.MethodGet, "/api/v1/assistant", false},
		{http.MethodPut, "/api/v1/assistant", false},
		{http.MethodPatch, "/api/v1/assistant/notes/n1", false},
		{http.MethodDelete, "/api/v1/assistant/notes/n1", false},
	} {
		if got := IsLANControlBlockedForTest(tc.method, tc.path); got != tc.blocked {
			t.Errorf("%s %s blocked = %v, want %v", tc.method, tc.path, got, tc.blocked)
		}
	}
}

// The phone reads the summary lines on the mail card, and nothing else of the mail.
func TestLANServesOnlyTheMailSummaryToThePhone(t *testing.T) {
	if IsLANControlBlockedForTest(http.MethodGet, "/api/v1/mail/understood") {
		t.Error("GET /api/v1/mail/understood must reach the phone")
	}
	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/api/v1/mail/understood"},
		{http.MethodDelete, "/api/v1/mail/understood"},
		{http.MethodGet, "/api/v1/mail/understood/x"},
	} {
		if !IsLANControlBlockedForTest(tc.method, tc.path) {
			t.Errorf("%s %s must stay blocked", tc.method, tc.path)
		}
	}
}

// Signing in to the owner's mail opens a browser on this computer, and the page lists
// addresses: a paired phone never reaches any of it.
func TestLANNeverServesTheMailSettings(t *testing.T) {
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/api/v1/mail"},
		{http.MethodPatch, "/api/v1/mail"},
		{http.MethodDelete, "/api/v1/mail"},
		{http.MethodPut, "/api/v1/mail/client"},
		{http.MethodPost, "/api/v1/mail/client/check"},
		{http.MethodPost, "/api/v1/mail/sign-in"},
		{http.MethodGet, "/api/v1/mail/sign-in/x"},
		{http.MethodDelete, "/api/v1/mail/accounts/a1"},
	} {
		if !IsLANControlBlockedForTest(tc.method, tc.path) {
			t.Errorf("%s %s must be blocked on the phone listener", tc.method, tc.path)
		}
	}
}
