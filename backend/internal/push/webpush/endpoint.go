package webpush

import (
	"errors"
	"net/netip"
	"net/url"
	"strings"
)

// ErrEndpointNotAllowed is returned for a push endpoint that is not an https
// address of a known push service. A subscription is data the phone sends us;
// without this check it could make the daemon call any address.
var ErrEndpointNotAllowed = errors.New("webpush: endpoint is not a known push service")

// Policy decides which push endpoints the daemon may call.
type Policy interface {
	Allowed(endpoint string) error
}

// knownHostSuffixes are the push services browsers use: Apple (Safari and
// Home Screen apps), Google (Chrome, Android), Mozilla (Firefox) and Microsoft
// (Edge). A host matches when it is the suffix itself or a subdomain of it.
var knownHostSuffixes = []string{
	"push.apple.com",
	"fcm.googleapis.com",
	"push.services.mozilla.com",
	"notify.windows.com",
}

// KnownServices is the production policy.
var KnownServices Policy = knownServices{}

type knownServices struct{}

// Allowed accepts only an https URL, with no user info, on the default port,
// whose host is a name (never an IP address) of a known push service.
func (knownServices) Allowed(endpoint string) error {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Host == "" || u.Fragment != "" {
		return ErrEndpointNotAllowed
	}
	if p := u.Port(); p != "" && p != "443" {
		return ErrEndpointNotAllowed
	}
	host := strings.ToLower(u.Hostname())
	if host == "" || strings.HasSuffix(host, ".") {
		return ErrEndpointNotAllowed
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return ErrEndpointNotAllowed
	}
	for _, suffix := range knownHostSuffixes {
		if host == suffix || strings.HasSuffix(host, "."+suffix) {
			return nil
		}
	}
	return ErrEndpointNotAllowed
}
