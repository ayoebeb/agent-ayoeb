// Package mobilepwa serves the phone web app (a progressive web app that an
// iPhone can add to its Home Screen) from the daemon's opt-in LAN listener.
//
// The app is built from the frontend repo into ./app before the daemon is
// compiled (frontend/scripts/build-daemon.mjs). The directory is embedded, so
// the app ships inside the one daemon binary. Only static shell assets live
// here: the HTML page, scripts, styles, icons, the manifest and a small service
// worker. They carry no user data; every API call the app makes still goes
// through the LAN listener's password check. See
// docs/adr/0007-phone-app-static-shell.md.
package mobilepwa

import (
	"embed"
	"io/fs"
	"net/http"
	"path"
	"strings"
)

// BasePath is where the app is served, with no trailing slash. The app itself
// uses relative URLs, so a reverse proxy that forwards /m/ works unchanged.
const BasePath = "/m"

//go:embed all:app
var embedded embed.FS

// IsPath reports whether urlPath belongs to the phone app: BasePath itself or
// anything below it, on a segment boundary ("/mobile" is not the app).
func IsPath(urlPath string) bool {
	return urlPath == BasePath || strings.HasPrefix(urlPath, BasePath+"/")
}

// Handler serves the app that was embedded at build time.
func Handler() http.Handler {
	sub, err := fs.Sub(embedded, "app")
	if err != nil {
		// The embed directive guarantees the directory exists.
		panic(err)
	}
	return NewHandler(sub)
}

// NewHandler serves files from root under BasePath. A root without index.html
// (a daemon built without the frontend) answers with a short explanation
// instead of a bare 404, so the owner can tell why the app is missing.
func NewHandler(root fs.FS) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if r.URL.Path == BasePath {
			http.Redirect(w, r, BasePath+"/", http.StatusMovedPermanently)
			return
		}
		name := strings.TrimPrefix(path.Clean(strings.TrimPrefix(r.URL.Path, BasePath)), "/")
		if name == "" || name == "." {
			name = "index.html"
		}
		// Dotfiles (the .gitkeep that keeps the directory in git) are not assets.
		for _, part := range strings.Split(name, "/") {
			if strings.HasPrefix(part, ".") {
				http.NotFound(w, r)
				return
			}
		}
		data, err := fs.ReadFile(root, name)
		if err != nil {
			if name == "index.html" {
				serveMissing(w, r)
				return
			}
			http.NotFound(w, r)
			return
		}
		setHeaders(w, name)
		if r.Method == http.MethodHead {
			return
		}
		_, _ = w.Write(data) //nolint:gosec // G705: the bytes are files compiled into the daemon (go:embed), not request data; the page is served under a strict CSP
	})
}

var contentTypes = map[string]string{
	".html":        "text/html; charset=utf-8",
	".js":          "text/javascript; charset=utf-8",
	".mjs":         "text/javascript; charset=utf-8",
	".css":         "text/css; charset=utf-8",
	".json":        "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json; charset=utf-8",
	".png":         "image/png",
	".svg":         "image/svg+xml",
	".ico":         "image/x-icon",
	".woff2":       "font/woff2",
	".txt":         "text/plain; charset=utf-8",
}

func setHeaders(w http.ResponseWriter, name string) {
	h := w.Header()
	ext := strings.ToLower(path.Ext(name))
	if ct, ok := contentTypes[ext]; ok {
		h.Set("Content-Type", ct)
	} else {
		h.Set("Content-Type", "application/octet-stream")
	}
	// Vite names files under assets/ by their content hash, so those never go
	// stale. Everything else (the page, the manifest, the service worker) must
	// be re-checked, or a phone keeps an old app after an update.
	if strings.HasPrefix(name, "assets/") {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	if name == "sw.js" {
		h.Set("Service-Worker-Allowed", BasePath+"/")
	}
	setSecurityHeaders(h)
}

// setSecurityHeaders confines the page to its own origin: it may load only its
// own files and call only its own daemon.
func setSecurityHeaders(h http.Header) {
	h.Set("Content-Security-Policy",
		"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "+
			"connect-src 'self'; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; "+
			"form-action 'self'; frame-ancestors 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Frame-Options", "DENY")
}

const missingPage = `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
	`<meta name="viewport" content="width=device-width,initial-scale=1"><title>Ayo</title>` +
	`<style>body{font:16px system-ui;margin:2rem;background:#1b1c1d;color:#eee}</style></head>` +
	`<body><h1>Phone app not included</h1><p>This Ayo build was compiled without the phone app. ` +
	`Run <code>npm run build:daemon</code> in the frontend folder, then restart Ayo.</p></body></html>`

func serveMissing(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	setSecurityHeaders(h)
	w.WriteHeader(http.StatusNotFound)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(missingPage))
	}
}
