package mobilebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// Serve drives the tailnet-only HTTPS proxy that fronts the Connect Mobile
// bridge, so phones reach it over TLS with Tailscale's certificate instead of
// plaintext HTTP. Tailnet-only: this is `serve`, never `funnel`, so nothing is
// exposed publicly.
type Serve struct {
	// Run is the CLI runner; nil means the real tailscale binary.
	Run TailscaleRunner
}

// NewServe returns a Serve backed by the real tailscale CLI.
func NewServe() *Serve { return &Serve{} }

func (s *Serve) run(ctx context.Context, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, tailscaleTimeout)
	defer cancel()
	if s.Run != nil {
		return s.Run(ctx, args...)
	}
	return execTailscale(ctx, args...)
}

// servePorts are the HTTPS ports Apply may use, in order: 443 is the standard
// one, 8443 the fallback when something else already holds 443.
var servePorts = []int{443, 8443}

// ErrServePortsBusy means every port Apply may use already serves something
// that is not Ayo's bridge. Nothing was changed.
var ErrServePortsBusy = errors.New("tailscale serve ports 443 and 8443 are both in use by something else")

// ServeEntry is one HTTPS port the node serves on. Proxy is the loopback port
// its "/" handler forwards to, or 0 when it forwards anywhere else.
type ServeEntry struct {
	HTTPSPort int
	Proxy     int
}

// OwnServePort is the lowest HTTPS port whose "/" handler proxies to the
// bridge's own local port, or 0. That is the only ownership test: a serve
// entry that points anywhere else is someone else's and is never changed.
func OwnServePort(entries []ServeEntry, bridgePort int) int {
	if bridgePort <= 0 {
		return 0
	}
	own := 0
	for _, e := range entries {
		if e.Proxy == bridgePort && (own == 0 || e.HTTPSPort < own) {
			own = e.HTTPSPort
		}
	}
	return own
}

// Entries lists what the node serves over HTTPS. The error is set when the
// status cannot be read, which callers must not treat as "nothing is served".
func (s *Serve) Entries(ctx context.Context) ([]ServeEntry, error) {
	out, err := s.run(ctx, "serve", "status", "--json")
	if err != nil {
		return nil, err
	}
	var parsed struct {
		TCP map[string]json.RawMessage `json:"TCP"`
		Web map[string]struct {
			Handlers map[string]struct{ Proxy string } `json:"Handlers"`
		} `json:"Web"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return nil, err
	}
	byPort := map[int]*ServeEntry{}
	entry := func(port int) *ServeEntry {
		if byPort[port] == nil {
			byPort[port] = &ServeEntry{HTTPSPort: port}
		}
		return byPort[port]
	}
	for key := range parsed.TCP {
		if port, err := strconv.Atoi(key); err == nil {
			entry(port)
		}
	}
	// parsed.Web is keyed "hostname:port".
	for key, site := range parsed.Web {
		i := strings.LastIndex(key, ":")
		if i < 0 {
			continue
		}
		port, err := strconv.Atoi(key[i+1:])
		if err != nil {
			continue
		}
		e := entry(port)
		h, ok := site.Handlers["/"]
		if !ok {
			continue
		}
		u, err := url.Parse(h.Proxy)
		if err != nil || (u.Hostname() != "127.0.0.1" && u.Hostname() != "localhost" && u.Hostname() != "::1") {
			continue
		}
		if p, err := strconv.Atoi(u.Port()); err == nil {
			e.Proxy = p
		}
	}
	entries := make([]ServeEntry, 0, len(byPort))
	for _, e := range byPort {
		entries = append(entries, *e)
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].HTTPSPort < entries[j].HTTPSPort })
	return entries, nil
}

// Apply makes the tailnet HTTPS proxy point at the given local bridge port and
// returns the HTTPS port it is on. It never replaces a serve entry that points
// anywhere else: an entry already proxying to the bridge is reused as it is,
// otherwise 443 is used when free, else 8443, else ErrServePortsBusy.
// Idempotent, and safe to call on every listener start.
func (s *Serve) Apply(ctx context.Context, bridgePort int) (int, error) {
	entries, err := s.Entries(ctx)
	if err != nil {
		return 0, fmt.Errorf("tailscale serve status: %w", err)
	}
	if own := OwnServePort(entries, bridgePort); own > 0 {
		return own, nil
	}
	for _, port := range servePorts {
		if !slices.ContainsFunc(entries, func(e ServeEntry) bool { return e.HTTPSPort == port }) {
			target := fmt.Sprintf("http://127.0.0.1:%d", bridgePort)
			if _, err := s.run(ctx, "serve", "--bg", fmt.Sprintf("--https=%d", port), target); err != nil {
				return 0, fmt.Errorf("tailscale serve --https=%d %s: %w", port, target, err)
			}
			return port, nil
		}
	}
	return 0, ErrServePortsBusy
}

// Clear turns off every serve entry that proxies to the given bridge port, and
// nothing else. Idempotent: with no such entry there is nothing to do.
func (s *Serve) Clear(ctx context.Context, bridgePort int) error {
	if bridgePort <= 0 {
		return nil
	}
	entries, err := s.Entries(ctx)
	if err != nil {
		return fmt.Errorf("tailscale serve status: %w", err)
	}
	for _, e := range entries {
		if e.Proxy != bridgePort {
			continue
		}
		if _, err := s.run(ctx, "serve", fmt.Sprintf("--https=%d", e.HTTPSPort), "off"); err != nil {
			return fmt.Errorf("tailscale serve --https=%d off: %w", e.HTTPSPort, err)
		}
	}
	return nil
}

// ErrServePortTaken means the HTTPS port already serves something. Nothing was
// changed: an entry Ayo did not make there is never replaced.
var ErrServePortTaken = errors.New("tailscale serve port is in use by something else")

// Info reports this node's MagicDNS name and whether the tailnet can issue
// HTTPS certificates, through the same runner as the other calls.
func (s *Serve) Info(ctx context.Context) TailscaleInfo {
	run := s.Run
	if run == nil {
		run = execTailscale
	}
	return queryTailscale(ctx, run)
}

// ApplyAt serves httpsPort and proxies it to the loopback port proxyPort. It is
// for callers that own a proxy of their own (a localhost page shared to a
// phone), not for the bridge. An entry at httpsPort that already points at
// proxyPort is reused; any other entry is somebody else's and ErrServePortTaken
// is returned without touching it.
func (s *Serve) ApplyAt(ctx context.Context, httpsPort, proxyPort int) error {
	if httpsPort <= 0 || httpsPort > 65535 || proxyPort <= 0 {
		return fmt.Errorf("tailscale serve: invalid ports %d -> %d", httpsPort, proxyPort)
	}
	entries, err := s.Entries(ctx)
	if err != nil {
		return fmt.Errorf("tailscale serve status: %w", err)
	}
	for _, e := range entries {
		if e.HTTPSPort != httpsPort {
			continue
		}
		if e.Proxy == proxyPort {
			return nil
		}
		return ErrServePortTaken
	}
	target := fmt.Sprintf("http://127.0.0.1:%d", proxyPort)
	if _, err := s.run(ctx, "serve", "--bg", fmt.Sprintf("--https=%d", httpsPort), target); err != nil {
		return fmt.Errorf("tailscale serve --https=%d %s: %w", httpsPort, target, err)
	}
	return nil
}

// ClearAt turns off the serve entry on httpsPort only when it proxies to
// proxyPort, which is what makes it ours. An entry that points anywhere else, or
// no entry at all, is left alone and is not an error.
func (s *Serve) ClearAt(ctx context.Context, httpsPort, proxyPort int) error {
	if httpsPort <= 0 || proxyPort <= 0 {
		return nil
	}
	entries, err := s.Entries(ctx)
	if err != nil {
		return fmt.Errorf("tailscale serve status: %w", err)
	}
	for _, e := range entries {
		if e.HTTPSPort == httpsPort && e.Proxy == proxyPort {
			if _, err := s.run(ctx, "serve", fmt.Sprintf("--https=%d", httpsPort), "off"); err != nil {
				return fmt.Errorf("tailscale serve --https=%d off: %w", httpsPort, err)
			}
			return nil
		}
	}
	return nil
}
