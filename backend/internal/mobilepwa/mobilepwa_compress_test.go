package mobilepwa

import (
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func bigRoot() fstest.MapFS {
	script := strings.Repeat("console.log('ayo phone app');\n", 80)
	return fstest.MapFS{
		"index.html":           {Data: []byte("<!doctype html><title>Ayo</title>" + strings.Repeat("<p>Ayo</p>", 60))},
		"assets/app-abc123.js": {Data: []byte(script)},
		"manifest.webmanifest": {Data: []byte(`{"name":"Ayo"}`)},
		"icons/big.png":        {Data: []byte(strings.Repeat("png-bytes-", 100))},
	}
}

func getWith(h http.Handler, method, target, acceptEncoding string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, nil)
	if acceptEncoding != "" {
		req.Header.Set("Accept-Encoding", acceptEncoding)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestCompressesTextForAPhoneThatAsks(t *testing.T) {
	h := NewHandler(bigRoot())
	plain := getWith(h, http.MethodGet, "/m/assets/app-abc123.js", "")
	if plain.Header().Get("Content-Encoding") != "" {
		t.Fatalf("a client that did not ask must get plain bytes, got %q", plain.Header().Get("Content-Encoding"))
	}
	if plain.Header().Get("Vary") != "Accept-Encoding" {
		t.Errorf("Vary = %q, want Accept-Encoding so a cache keeps both forms", plain.Header().Get("Vary"))
	}
	for _, ask := range []string{"gzip", "gzip, deflate, br", "deflate, gzip;q=0.8"} {
		for i := 0; i < 2; i++ { // the second pass is served from the compressed copy
			rec := getWith(h, http.MethodGet, "/m/assets/app-abc123.js", ask)
			if rec.Header().Get("Content-Encoding") != "gzip" {
				t.Fatalf("%q: Content-Encoding = %q", ask, rec.Header().Get("Content-Encoding"))
			}
			zr, err := gzip.NewReader(rec.Body)
			if err != nil {
				t.Fatalf("%q: not gzip: %v", ask, err)
			}
			unpacked, _ := io.ReadAll(zr)
			if string(unpacked) != plain.Body.String() {
				t.Errorf("%q: unpacked bytes differ from the plain file", ask)
			}
			if rec.Body.Len() >= plain.Body.Len() {
				t.Errorf("%q: %d bytes is not smaller than %d", ask, rec.Body.Len(), plain.Body.Len())
			}
			if rec.Header().Get("Content-Length") == "" || rec.Header().Get("Cache-Control") != plain.Header().Get("Cache-Control") {
				t.Errorf("%q: length or cache header lost: %v", ask, rec.Header())
			}
		}
	}
}

func TestLeavesSmallFilesImagesAndRefusedGzipAlone(t *testing.T) {
	h := NewHandler(bigRoot())
	for target, ask := range map[string]string{
		"/m/manifest.webmanifest": "gzip", // too small to be worth it
		"/m/icons/big.png":        "gzip", // images are already packed
		"/m/assets/app-abc123.js": "gzip;q=0",
	} {
		rec := getWith(h, http.MethodGet, target, ask)
		if rec.Header().Get("Content-Encoding") != "" {
			t.Errorf("%s with %q must stay plain, got %q", target, ask, rec.Header().Get("Content-Encoding"))
		}
	}
}

func TestHeadAnswersLikeGetWithoutABody(t *testing.T) {
	h := NewHandler(bigRoot())
	get := getWith(h, http.MethodGet, "/m/", "gzip")
	head := getWith(h, http.MethodHead, "/m/", "gzip")
	if head.Body.Len() != 0 || head.Header().Get("Content-Length") != get.Header().Get("Content-Length") || head.Header().Get("Content-Encoding") != "gzip" {
		t.Errorf("HEAD headers differ from GET: %v vs %v", head.Header(), get.Header())
	}
}

func TestSecurityHeadersOnEverything(t *testing.T) {
	h := NewHandler(bigRoot())
	for _, target := range []string{"/m/", "/m/assets/app-abc123.js", "/m/manifest.webmanifest", "/m/icons/big.png"} {
		rec := getWith(h, http.MethodGet, target, "gzip")
		for header, want := range map[string]string{
			"X-Content-Type-Options":       "nosniff",
			"Referrer-Policy":              "no-referrer",
			"X-Frame-Options":              "DENY",
			"Cross-Origin-Resource-Policy": "same-origin",
		} {
			if rec.Header().Get(header) != want {
				t.Errorf("%s: %s = %q, want %q", target, header, rec.Header().Get(header), want)
			}
		}
		if pp := rec.Header().Get("Permissions-Policy"); !strings.Contains(pp, "camera=()") || !strings.Contains(pp, "microphone=()") {
			t.Errorf("%s: Permissions-Policy = %q", target, pp)
		}
		if !strings.Contains(rec.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
			t.Errorf("%s: no CSP", target)
		}
	}
}
