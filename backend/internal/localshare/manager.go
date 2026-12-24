package localshare

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

// Errors a caller maps to a message for the person on the phone.
var (
	// ErrInvalidPort: not a TCP port number.
	ErrInvalidPort = errors.New("not a valid port")
	// ErrPortRefused: the port belongs to Ayo itself.
	ErrPortRefused = errors.New("this port belongs to Ayo and is never shared")
	// ErrNothingRunning: nothing on this PC answers HTTP on the port.
	ErrNothingRunning = errors.New("nothing answers HTTP on this port")
	// ErrTailscaleUnavailable: Tailscale cannot serve to the phone right now.
	ErrTailscaleUnavailable = errors.New("tailscale is not available")
	// ErrNoFreePort: every HTTPS port Ayo may use for a share is taken.
	ErrNoFreePort = errors.New("no free tailscale https port for a share")
)

// The HTTPS ports a share may use. Away from 443, 8443 and the other ports
// people already serve; the preferred port of a target is derived from the
// target so the same page gets the same address.
const (
	firstServePort = 20000
	lastServePort  = 29999
)

// DefaultIdleTimeout is how long a share stays open without a request.
const DefaultIdleTimeout = 30 * time.Minute

// Config wires a Manager. Only StatePath and Refused matter in production;
// the rest exist so tests never touch the network, the clock or tailscale.
type Config struct {
	// Serve drives tailscale; its Run is replaced by a fake in tests.
	Serve *mobilebridge.Serve
	// StatePath is the JSON file that keeps the address of each target and the
	// shares Ayo has open, under ~/.ao.
	StatePath string
	// Refused lists loopback ports that belong to Ayo (daemon, phone listener,
	// preview, dev server). Called on every share.
	Refused func() []int
	// RefusedRanges are inclusive port ranges that belong to Ayo, such as the
	// range its preview proxies listen in.
	RefusedRanges [][2]int
	// IdleTimeout closes a share nobody used for this long. Zero means the default.
	IdleTimeout time.Duration
	Now         func() time.Time
	Log         *slog.Logger

	// Probe reports whether the port answers HTTP. Default: a real GET.
	Probe func(ctx context.Context, port int) error
	// Listen opens the loopback listener for a proxy. Default: 127.0.0.1:0.
	Listen func() (net.Listener, error)
	// Dial reaches the shared page. Default: 127.0.0.1 then ::1.
	Dial func(ctx context.Context, port int) (net.Conn, error)
}

// Result is what a successful share tells the phone.
type Result struct {
	// Port is the shared localhost port.
	Port int
	// HTTPSPort is the tailnet port serving it.
	HTTPSPort int
	// Origin is "https://<node>.ts.net:<httpsPort>": append path, query and hash.
	Origin string
}

type share struct {
	target, httpsPort, proxyPort int
	srv                          *http.Server
	active                       atomic.Int32
	lastUse                      atomic.Int64 // unix nanos
}

// Manager owns the open shares.
type Manager struct {
	cfg Config

	mu     sync.Mutex
	shares map[int]*share // by target port
}

// New returns a Manager with its defaults filled in.
func New(cfg Config) *Manager {
	if cfg.Serve == nil {
		cfg.Serve = mobilebridge.NewServe()
	}
	if cfg.IdleTimeout <= 0 {
		cfg.IdleTimeout = DefaultIdleTimeout
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Log == nil {
		cfg.Log = slog.Default()
	}
	if cfg.Dial == nil {
		cfg.Dial = dialLoopback
	}
	if cfg.Listen == nil {
		cfg.Listen = func() (net.Listener, error) { return net.Listen("tcp4", "127.0.0.1:0") }
	}
	m := &Manager{cfg: cfg, shares: map[int]*share{}}
	if cfg.Probe == nil {
		m.cfg.Probe = m.probeHTTP
	}
	return m
}

// state is the file under ~/.ao.
type state struct {
	// Ports remembers the HTTPS port of every target, so a page keeps its
	// address (and the logins on it) across closes and restarts.
	Ports map[string]int `json:"ports,omitempty"`
	// Live lists the serve entries Ayo made and has not removed yet. After a
	// crash they are how Ayo finds its own leftovers, and nothing else.
	Live []liveEntry `json:"live,omitempty"`
}

type liveEntry struct {
	HTTPSPort int `json:"httpsPort"`
	ProxyPort int `json:"proxyPort"`
}

func (m *Manager) load() state {
	var st state
	if m.cfg.StatePath == "" {
		return st
	}
	if b, err := os.ReadFile(m.cfg.StatePath); err == nil {
		_ = json.Unmarshal(b, &st)
	}
	return st
}

func (m *Manager) save(st state) {
	if m.cfg.StatePath == "" {
		return
	}
	b, err := json.MarshalIndent(st, "", "  ")
	if err == nil {
		err = os.MkdirAll(filepath.Dir(m.cfg.StatePath), 0o700)
	}
	if err == nil {
		tmp := m.cfg.StatePath + ".tmp"
		if err = os.WriteFile(tmp, b, 0o600); err == nil {
			err = os.Rename(tmp, m.cfg.StatePath)
		}
	}
	if err != nil {
		m.cfg.Log.Warn("localshare: cannot save state", "err", err)
	}
}

func (s *share) entry() liveEntry { return liveEntry{HTTPSPort: s.httpsPort, ProxyPort: s.proxyPort} }

// withEntry adds one entry to the persisted list. The rest of the list stays:
// it may hold leftovers of a crashed run that Cleanup has not removed yet, or
// could not remove, and they must survive until it does.
func withEntry(live []liveEntry, e liveEntry) []liveEntry {
	if slices.Contains(live, e) {
		return live
	}
	return append(slices.Clone(live), e)
}

// withoutEntry takes one entry off the persisted list and keeps the others.
func withoutEntry(live []liveEntry, e liveEntry) []liveEntry {
	return slices.DeleteFunc(slices.Clone(live), func(x liveEntry) bool { return x == e })
}

// refused reports whether the port is one Ayo must not share: its own
// listeners, and the proxies and tailnet ports of other shares.
func (m *Manager) refused(port int) bool {
	if m.cfg.Refused != nil {
		for _, p := range m.cfg.Refused() {
			if p == port {
				return true
			}
		}
	}
	for _, r := range m.cfg.RefusedRanges {
		if port >= r[0] && port <= r[1] {
			return true
		}
	}
	for _, s := range m.shares {
		if s.proxyPort == port || s.httpsPort == port {
			return true
		}
	}
	return false
}

// Share makes a page of localhost:port reachable on the tailnet and returns its
// address. The same port gets the same address again. Only a port somebody asked
// for is ever looked at.
func (m *Manager) Share(ctx context.Context, port int) (Result, error) {
	if port < 1 || port > 65535 {
		return Result{}, ErrInvalidPort
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if s := m.shares[port]; s != nil {
		// Already open. Check the page is still there before telling the phone to go.
		if err := m.cfg.Probe(ctx, port); err != nil {
			return Result{}, fmt.Errorf("%w: %w", ErrNothingRunning, err)
		}
		s.lastUse.Store(m.cfg.Now().UnixNano())
		return m.result(ctx, s)
	}
	if m.refused(port) {
		return Result{}, ErrPortRefused
	}
	if err := m.cfg.Probe(ctx, port); err != nil {
		return Result{}, fmt.Errorf("%w: %w", ErrNothingRunning, err)
	}
	info := m.cfg.Serve.Info(ctx)
	if info.Name == "" {
		return Result{}, fmt.Errorf("%w: no tailscale node name", ErrTailscaleUnavailable)
	}
	if !info.CertsEnabled {
		return Result{}, fmt.Errorf("%w: https certificates are off for this tailnet", ErrTailscaleUnavailable)
	}
	entries, err := m.cfg.Serve.Entries(ctx)
	if err != nil {
		return Result{}, fmt.Errorf("%w: %w", ErrTailscaleUnavailable, err)
	}
	st := m.load()
	httpsPort, ok := m.pickHTTPSPort(port, st, entries)
	if !ok {
		return Result{}, ErrNoFreePort
	}

	ln, err := m.cfg.Listen()
	if err != nil {
		return Result{}, fmt.Errorf("share: listen: %w", err)
	}
	addr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		_ = ln.Close()
		return Result{}, errors.New("share: listener is not TCP")
	}
	proxyPort := addr.Port
	s := &share{target: port, httpsPort: httpsPort, proxyPort: proxyPort}
	s.lastUse.Store(m.cfg.Now().UnixNano())
	s.srv = &http.Server{Handler: m.track(s, newProxy(port, m.cfg.Dial)), ReadHeaderTimeout: 30 * time.Second}
	go func() { _ = s.srv.Serve(ln) }()

	// The entry is written down before it is made, so a crash in between
	// leaves a record to clean up rather than an entry nobody knows about.
	m.shares[port] = s
	if st.Ports == nil {
		st.Ports = map[string]int{}
	}
	st.Ports[strconv.Itoa(port)] = httpsPort
	st.Live = withEntry(st.Live, s.entry())
	m.save(st)
	if err := m.cfg.Serve.ApplyAt(ctx, httpsPort, proxyPort); err != nil {
		delete(m.shares, port)
		_ = s.srv.Close()
		st.Live = withoutEntry(st.Live, s.entry())
		m.save(st)
		if errors.Is(err, mobilebridge.ErrServePortTaken) {
			return Result{}, ErrNoFreePort
		}
		return Result{}, fmt.Errorf("%w: %w", ErrTailscaleUnavailable, err)
	}
	return Result{Port: port, HTTPSPort: httpsPort, Origin: originOf(info.Name, httpsPort)}, nil
}

func (m *Manager) result(ctx context.Context, s *share) (Result, error) {
	info := m.cfg.Serve.Info(ctx)
	if info.Name == "" {
		return Result{}, fmt.Errorf("%w: no tailscale node name", ErrTailscaleUnavailable)
	}
	return Result{Port: s.target, HTTPSPort: s.httpsPort, Origin: originOf(info.Name, s.httpsPort)}, nil
}

func originOf(name string, httpsPort int) string {
	return "https://" + name + ":" + strconv.Itoa(httpsPort)
}

// pickHTTPSPort prefers the port this target had before, then one derived from
// the target, then the next free one. A port with any serve entry on it is
// somebody else's (leftovers of Ayo's own were removed at start) and is skipped.
func (m *Manager) pickHTTPSPort(target int, st state, entries []mobilebridge.ServeEntry) (int, bool) {
	taken := map[int]bool{}
	for _, e := range entries {
		taken[e.HTTPSPort] = true
	}
	for _, s := range m.shares {
		taken[s.httpsPort] = true
	}
	span := lastServePort - firstServePort + 1
	preferred := firstServePort + target%span
	if p, ok := st.Ports[strconv.Itoa(target)]; ok && p >= firstServePort && p <= lastServePort {
		preferred = p
	}
	for i := 0; i < span; i++ {
		p := firstServePort + (preferred-firstServePort+i)%span
		if !taken[p] {
			return p, true
		}
	}
	return 0, false
}

// track counts the open requests of a share and stamps its last use, so a long
// WebSocket keeps the share open and an idle page does not.
func (m *Manager) track(s *share, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.active.Add(1)
		s.lastUse.Store(m.cfg.Now().UnixNano())
		defer func() {
			s.lastUse.Store(m.cfg.Now().UnixNano())
			s.active.Add(-1)
		}()
		next.ServeHTTP(w, r)
	})
}

// closeShare stops one share and takes its serve entry off. If tailscale cannot
// be reached the record stays, so the next start finishes the job.
func (m *Manager) closeShare(ctx context.Context, s *share) {
	delete(m.shares, s.target)
	_ = s.srv.Close()
	err := m.cfg.Serve.ClearAt(ctx, s.httpsPort, s.proxyPort)
	st := m.load()
	if err != nil {
		m.cfg.Log.Warn("localshare: cannot remove serve entry; it is retried at next start", "httpsPort", s.httpsPort, "err", err)
		st.Live = withEntry(st.Live, s.entry())
	} else {
		st.Live = withoutEntry(st.Live, s.entry())
	}
	m.save(st)
}

// ReapIdle closes every share without a request for the idle timeout and with
// no open request. Returns how many were closed.
func (m *Manager) ReapIdle(ctx context.Context) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.cfg.Now()
	n := 0
	for _, s := range m.snapshot() {
		if s.active.Load() > 0 {
			continue
		}
		if now.Sub(time.Unix(0, s.lastUse.Load())) < m.cfg.IdleTimeout {
			continue
		}
		m.closeShare(ctx, s)
		n++
	}
	return n
}

func (m *Manager) snapshot() []*share {
	out := make([]*share, 0, len(m.shares))
	for _, s := range m.shares {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].target < out[j].target })
	return out
}

// Run closes idle shares once a minute until ctx ends.
func (m *Manager) Run(ctx context.Context) {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			m.ReapIdle(ctx)
		}
	}
}

// CloseAll closes every open share, for when Ayo stops.
func (m *Manager) CloseAll(ctx context.Context) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, s := range m.snapshot() {
		m.closeShare(ctx, s)
	}
}

// Cleanup removes the serve entries a previous run of Ayo left behind. It
// removes an entry only when both its HTTPS port and its proxy port match what
// Ayo wrote down; anything else on the node is not touched. Entries that could
// not be removed (tailscale not reachable) stay on the list.
func (m *Manager) Cleanup(ctx context.Context) {
	m.mu.Lock()
	defer m.mu.Unlock()
	st := m.load()
	var left []liveEntry
	for _, e := range st.Live {
		if m.owns(e) {
			// Made by this run and still in use.
			left = append(left, e)
			continue
		}
		if err := m.cfg.Serve.ClearAt(ctx, e.HTTPSPort, e.ProxyPort); err != nil {
			m.cfg.Log.Warn("localshare: leftover serve entry not removed", "httpsPort", e.HTTPSPort, "err", err)
			left = append(left, e)
		}
	}
	if len(st.Live) == 0 {
		return
	}
	st.Live = left
	m.save(st)
}

// probeHTTP asks the page for "/" once. Any HTTP answer counts, whatever the
// status; a port that is closed or speaks something else does not.
func (m *Manager) probeHTTP(ctx context.Context, port int) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	client := &http.Client{
		Transport: &http.Transport{
			DialContext:       func(c context.Context, _, _ string) (net.Conn, error) { return m.cfg.Dial(c, port) },
			DisableKeepAlives: true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://localhost:"+strconv.Itoa(port)+"/", http.NoBody)
	if err != nil {
		return err
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	_ = res.Body.Close()
	return nil
}

// owns reports whether an open share of this run is the entry.
func (m *Manager) owns(e liveEntry) bool {
	for _, s := range m.shares {
		if s.httpsPort == e.HTTPSPort && s.proxyPort == e.ProxyPort {
			return true
		}
	}
	return false
}
