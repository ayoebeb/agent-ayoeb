// Package localshare lets a phone on the owner's tailnet open a page that runs
// on this PC's localhost. Each shared port gets a small loopback-only reverse
// proxy plus one `tailscale serve` entry on its own HTTPS port, so the page
// has its own origin and absolute paths keep working.
//
// Tailnet only, never funnel. Ayo only ever removes a serve entry it made
// itself, recognised by the exact pair (HTTPS port, loopback proxy port).
package localshare

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// dialFunc opens a connection to a port of this PC.
type dialFunc func(ctx context.Context, port int) (net.Conn, error)

// dialLoopback reaches a dev server whichever loopback address it listens on:
// 127.0.0.1 only, ::1 only, or both. localhost is deliberately not resolved, so
// the answer never depends on the hosts file.
func dialLoopback(ctx context.Context, port int) (net.Conn, error) {
	var last error
	for _, host := range []string{"127.0.0.1", "::1"} {
		d := net.Dialer{Timeout: 3 * time.Second}
		c, err := d.DialContext(ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(port)))
		if err == nil {
			return c, nil
		}
		last = err
		if ctx.Err() != nil {
			break
		}
	}
	return nil, last
}

// unreachableText is what the phone shows when the page stopped running.
const unreachableText = "This page is not running on your PC any more."

// newProxy returns the handler that fronts one local port. The page sees
// itself as localhost:<port>: apps read the company or the allowed host from
// the address, and dev servers refuse hosts they do not know. So Host,
// X-Forwarded-Host, Origin and Referer are rewritten on the way in, and
// redirects and cookie domains on the way back. WebSockets (hot reload) pass
// through as they are.
func newProxy(target int, dial dialFunc) http.Handler {
	local := "localhost:" + strconv.Itoa(target)
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dial(ctx, target)
		},
		// The page's own Accept-Encoding passes untouched; nothing is re-encoded.
		DisableCompression:  true,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     30 * time.Second,
	}
	return &httputil.ReverseProxy{
		Transport: transport,
		Rewrite: func(pr *httputil.ProxyRequest) {
			public := publicHosts(pr.In)
			pr.Out.URL.Scheme = "http"
			pr.Out.URL.Host = local
			pr.Out.Host = local
			pr.Out.Header.Set("X-Forwarded-Host", local)
			for _, name := range []string{"Origin", "Referer"} {
				if v := pr.Out.Header.Get(name); v != "" {
					pr.Out.Header.Set(name, rewriteOrigin(name, v, public, local))
				}
			}
		},
		ModifyResponse: func(res *http.Response) error {
			if loc := res.Header.Get("Location"); loc != "" {
				res.Header.Set("Location", mapLocation(loc, target))
			}
			stripCookieDomains(res.Header)
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if errors.Is(err, context.Canceled) {
				return
			}
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(unreachableText))
		},
	}
}

// publicHosts is every host the phone may have used for this request.
func publicHosts(r *http.Request) map[string]bool {
	hosts := map[string]bool{}
	for _, h := range []string{r.Header.Get("X-Forwarded-Host"), r.Host} {
		if h = strings.ToLower(strings.TrimSpace(h)); h != "" {
			hosts[h] = true
		}
	}
	return hosts
}

// rewriteOrigin turns an Origin or Referer that names the public address into
// the local one. Anything else (another site, "null") is left as it was.
func rewriteOrigin(header, value string, public map[string]bool, local string) string {
	u, err := url.Parse(value)
	if err != nil || !public[strings.ToLower(u.Host)] {
		return value
	}
	if header == "Origin" {
		return "http://" + local
	}
	return "http://" + local + u.EscapedPath() + queryOf(u)
}

func queryOf(u *url.URL) string {
	if u.RawQuery == "" {
		return ""
	}
	return "?" + u.RawQuery
}

// mapLocation keeps a redirect on the public address: a Location that names
// the local page becomes a plain path, which the browser resolves against the
// address it is on. Redirects to other hosts stay as they are.
func mapLocation(loc string, target int) string {
	u, err := url.Parse(loc)
	if err != nil || !u.IsAbs() {
		return loc
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return loc
	}
	if !isLocalHost(u.Hostname()) || portOf(u) != target {
		return loc
	}
	out := u.EscapedPath()
	if out == "" {
		out = "/"
	}
	out += queryOf(u)
	if u.Fragment != "" {
		out += "#" + u.EscapedFragment()
	}
	return out
}

func isLocalHost(host string) bool {
	switch strings.ToLower(host) {
	case "localhost", "127.0.0.1", "::1":
		return true
	}
	return false
}

func portOf(u *url.URL) int {
	if p := u.Port(); p != "" {
		n, _ := strconv.Atoi(p)
		return n
	}
	if u.Scheme == "https" {
		return 443
	}
	return 80
}

// stripCookieDomains drops Domain= from Set-Cookie. A cookie the app scoped to
// "localhost" would be refused on the tailnet name; without a Domain it
// belongs to the exact address the phone is on, which is what a login needs.
func stripCookieDomains(h http.Header) {
	cookies := h.Values("Set-Cookie")
	if len(cookies) == 0 {
		return
	}
	h.Del("Set-Cookie")
	for _, c := range cookies {
		parts := strings.Split(c, ";")
		kept := parts[:1]
		for _, p := range parts[1:] {
			if strings.HasPrefix(strings.ToLower(strings.TrimSpace(p)), "domain=") {
				continue
			}
			kept = append(kept, p)
		}
		h.Add("Set-Cookie", strings.Join(kept, ";"))
	}
}
