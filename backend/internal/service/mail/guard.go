package mail

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
)

// Scope is the only permission Ayo asks Google for: to read mail. Google itself
// then refuses anything that writes, whatever the code did.
const Scope = "https://www.googleapis.com/auth/gmail.readonly"

// Endpoints are the addresses of Google's services. Tests point them at a local server.
type Endpoints struct {
	Auth   string // where the owner signs in (opened in the browser, never called by code)
	Token  string
	Revoke string
	// Gmail is the base of one mailbox, e.g. https://gmail.googleapis.com/gmail/v1/users/me
	Gmail string
}

// GoogleEndpoints are the real ones.
var GoogleEndpoints = Endpoints{ //nolint:gosec // public Google addresses, not credentials
	Auth:   "https://accounts.google.com/o/oauth2/v2/auth",
	Token:  "https://oauth2.googleapis.com/token",
	Revoke: "https://oauth2.googleapis.com/revoke",
	Gmail:  "https://gmail.googleapis.com/gmail/v1/users/me",
}

// ErrReadOnly is what any call that is not a plain read gets. It is returned by the
// HTTP client itself, before anything leaves the machine.
var ErrReadOnly = errors.New("mail client is read-only")

// readPaths are the only parts of a mailbox the client may read: who the mailbox
// is, what changed, and the headers of a mail. Not drafts, not settings, not
// attachments, not bodies.
var readPaths = []string{"/profile", "/history", "/messages", "/threads"}

// guard is the HTTP transport of every mail call. It allows a GET of the read
// paths under the mailbox, and a POST to the token and revoke addresses to keep the
// sign-in alive or to end it. Everything else (a POST, PUT, PATCH or DELETE to
// Gmail, any other host, a full mail body, an attachment) is refused here.
type guard struct {
	base http.RoundTripper
	ep   Endpoints
}

func (g guard) RoundTrip(req *http.Request) (*http.Response, error) {
	if !g.allowed(req) {
		return nil, ErrReadOnly
	}
	base := g.base
	if base == nil {
		base = http.DefaultTransport
	}
	return base.RoundTrip(req)
}

func sameHost(u *url.URL, raw string) bool {
	e, err := url.Parse(raw)
	return err == nil && strings.EqualFold(u.Scheme, e.Scheme) && strings.EqualFold(u.Host, e.Host)
}

func (g guard) allowed(req *http.Request) bool {
	u := req.URL
	switch req.Method {
	case http.MethodGet:
		if !sameHost(u, g.ep.Gmail) {
			return false
		}
		base, err := url.Parse(g.ep.Gmail)
		if err != nil || !strings.HasPrefix(u.Path, base.Path+"/") {
			return false
		}
		rest := strings.TrimPrefix(u.Path, base.Path)
		if strings.Contains(rest, "/attachments") {
			return false
		}
		ok := false
		for _, p := range readPaths {
			if rest == p || strings.HasPrefix(rest, p+"/") {
				ok = true
			}
		}
		if !ok {
			return false
		}
		// A single mail is only ever read as headers, never as a body.
		if strings.HasPrefix(rest, "/messages/") || strings.HasPrefix(rest, "/threads/") {
			// Exactly one format, and it is a headers-only one: a repeated parameter
			// could be read differently by Google than by this check.
			if f := u.Query()["format"]; len(f) != 1 || (f[0] != "metadata" && f[0] != "minimal") {
				return false
			}
		}
		return true
	case http.MethodPost:
		for _, raw := range []string{g.ep.Token, g.ep.Revoke} {
			e, err := url.Parse(raw)
			if err == nil && sameHost(u, raw) && u.Path == e.Path {
				return true
			}
		}
	}
	return false
}

// newHTTPClient is the client every mail call uses. It never follows a redirect:
// Google does not redirect these calls, and a redirect elsewhere is refused.
func newHTTPClient(base http.RoundTripper, ep Endpoints) *http.Client {
	return &http.Client{
		Transport:     guard{base: base, ep: ep},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}
