package mobilepwa

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func testRoot() fstest.MapFS {
	return fstest.MapFS{
		"index.html":            {Data: []byte("<!doctype html><title>Ayo</title>")},
		"sw.js":                 {Data: []byte("self.addEventListener('fetch',()=>{})")},
		"manifest.webmanifest":  {Data: []byte(`{"name":"Ayo"}`)},
		"assets/app-abc123.js":  {Data: []byte("console.log(1)")},
		"icons/apple-touch.png": {Data: []byte("png")},
		".gitkeep":              {Data: []byte("")},
	}
}

func get(h http.Handler, method, target string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, target, nil))
	return rec
}

func TestIsPath(t *testing.T) {
	for path, want := range map[string]bool{
		"/m": true, "/m/": true, "/m/assets/a.js": true,
		"/mobile": false, "/api/v1/stand": false, "/": false, "/mm/": false,
	} {
		if got := IsPath(path); got != want {
			t.Errorf("IsPath(%q) = %v, want %v", path, got, want)
		}
	}
}

func TestServesShellWithoutAnyCredential(t *testing.T) {
	h := NewHandler(testRoot())
	rec := get(h, http.MethodGet, "/m/")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "<title>Ayo</title>") {
		t.Fatalf("index: %d %q", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Errorf("index content type = %q", ct)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("index must be revalidated, got %q", cc)
	}
	csp := rec.Header().Get("Content-Security-Policy")
	for _, want := range []string{"default-src 'self'", "connect-src 'self'", "frame-ancestors 'none'"} {
		if !strings.Contains(csp, want) {
			t.Errorf("CSP %q lacks %q", csp, want)
		}
	}
}

func TestAssetHeaders(t *testing.T) {
	h := NewHandler(testRoot())
	asset := get(h, http.MethodGet, "/m/assets/app-abc123.js")
	if asset.Code != http.StatusOK || !strings.Contains(asset.Header().Get("Cache-Control"), "immutable") {
		t.Errorf("hashed asset: %d cache %q", asset.Code, asset.Header().Get("Cache-Control"))
	}
	sw := get(h, http.MethodGet, "/m/sw.js")
	if sw.Header().Get("Service-Worker-Allowed") != "/m/" || sw.Header().Get("Cache-Control") != "no-cache" {
		t.Errorf("service worker headers: %v", sw.Header())
	}
	manifest := get(h, http.MethodGet, "/m/manifest.webmanifest")
	if ct := manifest.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/manifest+json") {
		t.Errorf("manifest content type = %q", ct)
	}
	if icon := get(h, http.MethodGet, "/m/icons/apple-touch.png"); icon.Header().Get("Content-Type") != "image/png" {
		t.Errorf("icon content type = %q", icon.Header().Get("Content-Type"))
	}
}

func TestRedirectsBarePath(t *testing.T) {
	rec := get(NewHandler(testRoot()), http.MethodGet, "/m")
	if rec.Code != http.StatusMovedPermanently || rec.Header().Get("Location") != "/m/" {
		t.Fatalf("got %d %q", rec.Code, rec.Header().Get("Location"))
	}
}

func TestOnlyReadsAndNeverEscapesTheRoot(t *testing.T) {
	h := NewHandler(testRoot())
	if rec := get(h, http.MethodPost, "/m/"); rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST = %d, want 405", rec.Code)
	}
	for _, target := range []string{"/m/missing.js", "/m/.gitkeep", "/m/assets/../../etc/passwd", "/m/%2e%2e/secret"} {
		if rec := get(h, http.MethodGet, target); rec.Code != http.StatusNotFound && rec.Code != http.StatusMovedPermanently {
			t.Errorf("GET %s = %d, want 404", target, rec.Code)
		}
	}
	if rec := get(h, http.MethodHead, "/m/"); rec.Code != http.StatusOK || rec.Body.Len() != 0 {
		t.Errorf("HEAD = %d with %d body bytes", rec.Code, rec.Body.Len())
	}
}

func TestExplainsAMissingApp(t *testing.T) {
	rec := get(NewHandler(fstest.MapFS{".gitkeep": {}}), http.MethodGet, "/m/")
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "Phone app not included") {
		t.Fatalf("got %d %q", rec.Code, rec.Body.String())
	}
}

func TestEmbeddedHandlerBuilds(t *testing.T) {
	// The committed tree holds only .gitkeep until the frontend build fills app/.
	if rec := get(Handler(), http.MethodGet, "/m/.gitkeep"); rec.Code != http.StatusNotFound {
		t.Errorf("embedded dotfile = %d, want 404", rec.Code)
	}
}
