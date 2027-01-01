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
