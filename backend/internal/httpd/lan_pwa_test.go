package httpd

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilepwa"
)

// newPWATestLAN is a LAN manager whose shared router answers 200 "api", with a
// small phone app mounted, so the tests see which requests reach the router
// (behind the password) and which are served as static files.
func newPWATestLAN(t *testing.T) *LANManager {
	t.Helper()
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("api"))
	})
	m := NewMobileLAN(inner, "h_pwa", 0, nil, nil)
	m.SetPasswordHash(mobilebridge.HashPassword("secret12"))
	m.pwa = mobilepwaTestHandler()
	return m
}

func serveLAN(m *LANManager, method, target, bearer string, header http.Header) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, nil)
	req.RemoteAddr = "192.168.1.50:5000"
	for k, v := range header {
		req.Header[k] = v
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	rec := httptest.NewRecorder()
	m.dispatch().ServeHTTP(rec, req)
	return rec
}

func TestLANServesPhoneAppShellWithoutPassword(t *testing.T) {
	m := newPWATestLAN(t)
	for _, target := range []string{"/m/", "/m/manifest.webmanifest", "/m/sw.js", "/m/assets/app-1.js"} {
		if rec := serveLAN(m, http.MethodGet, target, "", nil); rec.Code != http.StatusOK {
			t.Errorf("GET %s without a password = %d, want 200", target, rec.Code)
		}
	}
}

func TestLANPhoneAppDoesNotOpenTheAPI(t *testing.T) {
	m := newPWATestLAN(t)
	// The app's own files are public; every API route still wants the password.
	for _, target := range []string{"/api/v1/stand", "/api/v1/sessions", "/api/v1/orchestrators", "/m/../api/v1/sessions"} {
		rec := serveLAN(m, http.MethodGet, target, "", nil)
		if rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), "api") {
			t.Errorf("GET %s without a password reached the API", target)
		}
	}
	if rec := serveLAN(m, http.MethodGet, "/api/v1/sessions", "wrong-pass", nil); rec.Code != http.StatusUnauthorized {
		t.Errorf("wrong password = %d, want 401", rec.Code)
	}
	if rec := serveLAN(m, http.MethodGet, "/api/v1/sessions", "secret12", nil); rec.Code != http.StatusOK || rec.Body.String() != "api" {
		t.Errorf("right password = %d %q, want the API", rec.Code, rec.Body.String())
	}
}

func TestLANPhoneAppIsReadOnlyAndSiblingsStayBehindAuth(t *testing.T) {
	m := newPWATestLAN(t)
	if rec := serveLAN(m, http.MethodPost, "/m/", "", nil); rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST /m/ = %d, want 405", rec.Code)
	}
	// "/mobile" and "/m2" are not the app: they fall through to the password check.
	for _, target := range []string{"/mobile", "/m2/", "/mx"} {
		if rec := serveLAN(m, http.MethodGet, target, "", nil); rec.Code != http.StatusUnauthorized {
			t.Errorf("GET %s = %d, want 401", target, rec.Code)
		}
	}
}

func TestBrowserRequestAllowedPhoneAppOrigin(t *testing.T) {
	allowed := exactAllowedOrigins([]string{"app://renderer"})
	check := func(origin, host string, bearer bool, extra http.Header) bool {
		req := httptest.NewRequest(http.MethodPost, "http://"+host+"/api/v1/sessions", nil)
		req.Host = host
		req.Header.Set("Origin", origin)
		for k, v := range extra {
			req.Header[k] = v
		}
		if bearer {
			req = req.WithContext(context.WithValue(req.Context(), lanBearerContextKey{}, true))
		}
		return browserRequestAllowed(req, allowed)
	}
	// The phone app's own origin, with the password: allowed.
	if !check("http://192.168.1.10:3011", "192.168.1.10:3011", true, nil) {
		t.Error("same-origin request with the password was refused")
	}
	// Behind a reverse proxy that forwards the public host.
	if !check("https://pc.tailnet.ts.net", "127.0.0.1:3011", true, http.Header{"X-Forwarded-Host": {"pc.tailnet.ts.net"}}) {
		t.Error("proxied same-origin request with the password was refused")
	}
	// Without the password the origin alone grants nothing.
	if check("http://192.168.1.10:3011", "192.168.1.10:3011", false, nil) {
		t.Error("same-origin request without the password was allowed")
	}
	// Another website's origin is refused even with the password.
	if check("https://evil.example", "192.168.1.10:3011", true, nil) {
		t.Error("foreign origin with the password was allowed")
	}
}

func TestOriginMatchesRequestHost(t *testing.T) {
	for _, tc := range []struct {
		origin, host string
		want         bool
	}{
		{"http://192.168.1.10:3011", "192.168.1.10:3011", true},
		{"http://192.168.1.10:3012", "192.168.1.10:3011", false},
		{"http://192.168.1.10:3011/x", "192.168.1.10:3011", false},
		{"http://user@192.168.1.10:3011", "192.168.1.10:3011", false},
		{"ftp://192.168.1.10:3011", "192.168.1.10:3011", false},
		{"null", "192.168.1.10:3011", false},
		{"", "192.168.1.10:3011", false},
	} {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.Host = tc.host
		if got := originMatchesRequestHost(tc.origin, req); got != tc.want {
			t.Errorf("originMatchesRequestHost(%q, host %q) = %v, want %v", tc.origin, tc.host, got, tc.want)
		}
	}
	// Two forwarded hosts are ambiguous and match nothing.
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Host = "127.0.0.1:3011"
	req.Header["X-Forwarded-Host"] = []string{"a.example", "evil.example"}
	if originMatchesRequestHost("https://evil.example", req) {
		t.Error("a doubled X-Forwarded-Host must not match")
	}
}

func mobilepwaTestHandler() http.Handler {
	return mobilepwa.NewHandler(fstest.MapFS{
		"index.html":           {Data: []byte("<title>Ayo</title>")},
		"manifest.webmanifest": {Data: []byte(`{"name":"Ayo"}`)},
		"sw.js":                {Data: []byte("//")},
		"assets/app-1.js":      {Data: []byte("1")},
	})
}
