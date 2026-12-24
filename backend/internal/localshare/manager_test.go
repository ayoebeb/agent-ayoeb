package localshare

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

// fakeTailscale stands in for the tailscale command: it keeps a serve table in
// memory and records every call, so no test touches the real configuration.
type fakeTailscale struct {
	mu       sync.Mutex
	name     string
	certs    bool
	down     bool
	entries  map[int]int // https port -> loopback proxy port (0 = not a loopback proxy)
	calls    [][]string
	failServ bool
}

func newFake() *fakeTailscale {
	return &fakeTailscale{name: "pc.tail1234.ts.net", certs: true, entries: map[int]int{}}
}

func (f *fakeTailscale) run(_ context.Context, args ...string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, append([]string(nil), args...))
	if f.down {
		return nil, errors.New("tailscale: not running")
	}
	switch {
	case len(args) == 2 && args[0] == "status":
		domains := "[]"
		if f.certs {
			domains = fmt.Sprintf(`["%s"]`, f.name)
		}
		return []byte(fmt.Sprintf(`{"Self":{"DNSName":"%s."},"CertDomains":%s}`, f.name, domains)), nil
	case len(args) == 3 && args[0] == "serve" && args[1] == "status":
		tcp, web := map[string]any{}, map[string]any{}
		for https, proxy := range f.entries {
			tcp[strconv.Itoa(https)] = map[string]bool{"HTTPS": true}
			target := "http://example.invalid:9"
			if proxy != 0 {
				target = fmt.Sprintf("http://127.0.0.1:%d", proxy)
			}
			web[fmt.Sprintf("%s:%d", f.name, https)] = map[string]any{"Handlers": map[string]any{"/": map[string]string{"Proxy": target}}}
		}
		return json.Marshal(map[string]any{"TCP": tcp, "Web": web})
	case len(args) == 4 && args[0] == "serve" && args[1] == "--bg":
		if f.failServ {
			return nil, errors.New("serve failed")
		}
		https, _ := strconv.Atoi(strings.TrimPrefix(args[2], "--https="))
		u := strings.TrimPrefix(args[3], "http://127.0.0.1:")
		proxy, _ := strconv.Atoi(u)
		f.entries[https] = proxy
		return nil, nil
	case len(args) == 3 && args[0] == "serve" && args[2] == "off":
		https, _ := strconv.Atoi(strings.TrimPrefix(args[1], "--https="))
		delete(f.entries, https)
		return nil, nil
	}
	return nil, fmt.Errorf("fake tailscale: unexpected %v", args)
}

func (f *fakeTailscale) snapshot() map[int]int {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[int]int{}
	for k, v := range f.entries {
		out[k] = v
	}
	return out
}

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *clock) advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

type fixture struct {
	m      *Manager
	ts     *fakeTailscale
	clock  *clock
	path   string
	listen []string
}

func newFixture(t *testing.T, refused ...int) *fixture {
	t.Helper()
	fx := &fixture{ts: newFake(), clock: &clock{t: time.Unix(1_000, 0)}, path: filepath.Join(t.TempDir(), "localshare.json")}
	fx.m = fx.build(refused, nil)
	t.Cleanup(func() { fx.m.CloseAll(context.Background()) })
	return fx
}

// build makes a Manager over the same fake and state file; probe nil means the
// default HTTP probe.
func (fx *fixture) build(refused []int, probe func(context.Context, int) error) *Manager {
	return New(Config{
		Serve:     &mobilebridge.Serve{Run: fx.ts.run},
		StatePath: fx.path,
		Refused:   func() []int { return refused },
		Now:       fx.clock.now,
		Listen: func() (net.Listener, error) {
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err == nil {
				fx.listen = append(fx.listen, ln.Addr().String())
			}
			return ln, err
		},
		Probe: probe,
	})
}

// page starts an HTTP server on loopback and returns its port.
func page(t *testing.T) int {
	t.Helper()
	port, stop := upstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "hello "+r.Host) }))
	t.Cleanup(stop)
	return port
}

func TestShareOpensOneServeEntryOnLoopbackProxy(t *testing.T) {
	fx := newFixture(t)
	port := page(t)
	res, err := fx.m.Share(context.Background(), port)
	if err != nil {
		t.Fatal(err)
	}
	if res.Port != port || res.HTTPSPort < firstServePort || res.HTTPSPort > lastServePort {
		t.Fatalf("result %+v", res)
	}
	if want := "https://pc.tail1234.ts.net:" + strconv.Itoa(res.HTTPSPort); res.Origin != want {
		t.Errorf("origin %q, want %q", res.Origin, want)
	}
	entries := fx.ts.snapshot()
	proxy, ok := entries[res.HTTPSPort]
	if !ok || len(entries) != 1 {
		t.Fatalf("serve table %v", entries)
	}
	if len(fx.listen) != 1 || !strings.HasPrefix(fx.listen[0], "127.0.0.1:") || fx.listen[0] != "127.0.0.1:"+strconv.Itoa(proxy) {
		t.Errorf("proxy listens on %v, serve points at %d", fx.listen, proxy)
	}
	// The page opens through the proxy under its own localhost identity.
	got, err := http.Get("http://127.0.0.1:" + strconv.Itoa(proxy) + "/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(got.Body)
	_ = got.Body.Close()
	if string(body) != "hello localhost:"+strconv.Itoa(port) {
		t.Errorf("body %q", body)
	}
	// Tailnet only: no call may ever be a funnel.
	for _, c := range fx.ts.calls {
		if strings.Contains(strings.Join(c, " "), "funnel") {
			t.Fatalf("funnel call: %v", c)
		}
	}
}

func TestSamePortKeepsItsAddress(t *testing.T) {
	fx := newFixture(t)
	port := page(t)
	first, err := fx.m.Share(context.Background(), port)
	if err != nil {
		t.Fatal(err)
	}
	// Asking again while open returns the same address and adds nothing.
	again, err := fx.m.Share(context.Background(), port)
	if err != nil || again.Origin != first.Origin || len(fx.ts.snapshot()) != 1 {
		t.Fatalf("again %+v %v, table %v", again, err, fx.ts.snapshot())
	}
	// After the share is closed, and even in a new Manager (a restart), it comes back.
	fx.m.CloseAll(context.Background())
	if len(fx.ts.snapshot()) != 0 {
		t.Fatalf("serve entry left after close: %v", fx.ts.snapshot())
	}
	restarted := fx.build(nil, nil)
	defer restarted.CloseAll(context.Background())
	third, err := restarted.Share(context.Background(), port)
	if err != nil || third.Origin != first.Origin {
		t.Fatalf("after restart %+v %v, want %s", third, err, first.Origin)
	}
}

func TestShareSkipsPortsOthersServe(t *testing.T) {
	fx := newFixture(t)
	port := page(t)
	// Somebody else holds 443, 8443, 8444 and the very port this page would get.
	preferred := firstServePort + port%(lastServePort-firstServePort+1)
	foreign := map[int]int{443: 4322, 8443: 3011, 8444: 13000, preferred: 5555}
	for k, v := range foreign {
		fx.ts.entries[k] = v
	}
	res, err := fx.m.Share(context.Background(), port)
	if err != nil {
		t.Fatal(err)
	}
	if _, taken := foreign[res.HTTPSPort]; taken {
		t.Fatalf("share took port %d which someone else serves", res.HTTPSPort)
	}
	table := fx.ts.snapshot()
	for k, v := range foreign {
		if table[k] != v {
			t.Errorf("foreign entry %d changed: %d -> %d", k, v, table[k])
		}
	}
	// Closing removes only our own entry.
	fx.m.CloseAll(context.Background())
	table = fx.ts.snapshot()
	if len(table) != len(foreign) {
		t.Fatalf("table after close: %v", table)
	}
	for k, v := range foreign {
		if table[k] != v {
			t.Errorf("foreign entry %d lost after close", k)
		}
	}
}

func TestShareRefusesAyoPortsAndBadNumbers(t *testing.T) {
	fx := newFixture(t, 3001, 3011)
	for _, p := range []int{3001, 3011} {
		if _, err := fx.m.Share(context.Background(), p); !errors.Is(err, ErrPortRefused) {
			t.Errorf("port %d: %v, want ErrPortRefused", p, err)
		}
	}
	for _, p := range []int{0, -1, 65536} {
		if _, err := fx.m.Share(context.Background(), p); !errors.Is(err, ErrInvalidPort) {
			t.Errorf("port %d: %v, want ErrInvalidPort", p, err)
		}
	}
	// Another share's loopback proxy and tailnet port are Ayo's too.
	port := page(t)
	res, err := fx.m.Share(context.Background(), port)
	if err != nil {
		t.Fatal(err)
	}
	proxy := fx.ts.snapshot()[res.HTTPSPort]
	for _, p := range []int{proxy, res.HTTPSPort} {
		if _, err := fx.m.Share(context.Background(), p); !errors.Is(err, ErrPortRefused) {
			t.Errorf("own share port %d: %v, want ErrPortRefused", p, err)
		}
	}
	if len(fx.ts.calls) == 0 {
		t.Fatal("expected the successful share to call tailscale")
	}
}

func TestRefusedPortNeverTouchesTailscaleOrTheNetwork(t *testing.T) {
	probed := false
	fx := newFixture(t, 3001)
	fx.m = fx.build([]int{3001}, func(context.Context, int) error { probed = true; return nil })
	if _, err := fx.m.Share(context.Background(), 3001); !errors.Is(err, ErrPortRefused) {
		t.Fatal(err)
	}
	if probed || len(fx.ts.calls) != 0 {
		t.Errorf("refused port was probed (%v) or reached tailscale (%v)", probed, fx.ts.calls)
	}
}

func TestShareRefusesPortsThatDoNotAnswerHTTP(t *testing.T) {
	fx := newFixture(t)
	closed, _ := net.Listen("tcp4", "127.0.0.1:0")
	closedPort := portOfListener(t, closed)
	_ = closed.Close()

	// Something that accepts and speaks another protocol.
	junk, _ := net.Listen("tcp4", "127.0.0.1:0")
	defer junk.Close()
	go func() {
		for {
			c, err := junk.Accept()
			if err != nil {
				return
			}
			_, _ = c.Write([]byte("SSH-2.0-OpenSSH\r\n"))
			_ = c.Close()
		}
	}()

	for name, p := range map[string]int{"closed": closedPort, "not http": portOfListener(t, junk)} {
		if _, err := fx.m.Share(context.Background(), p); !errors.Is(err, ErrNothingRunning) {
			t.Errorf("%s: %v, want ErrNothingRunning", name, err)
		}
	}
	if len(fx.ts.snapshot()) != 0 || len(fx.ts.calls) != 0 {
		t.Errorf("tailscale was used for a port that does not answer: %v", fx.ts.calls)
	}
}

func TestShareReportsTailscaleProblems(t *testing.T) {
	port := page(t)
	t.Run("down", func(t *testing.T) {
		fx := newFixture(t)
		fx.ts.down = true
		if _, err := fx.m.Share(context.Background(), port); !errors.Is(err, ErrTailscaleUnavailable) {
			t.Fatal(err)
		}
	})
	t.Run("certificates off", func(t *testing.T) {
		fx := newFixture(t)
		fx.ts.certs = false
		if _, err := fx.m.Share(context.Background(), port); !errors.Is(err, ErrTailscaleUnavailable) {
			t.Fatal(err)
		}
		if len(fx.ts.snapshot()) != 0 {
			t.Fatal("serve entry made without certificates")
		}
	})
	t.Run("serve command fails", func(t *testing.T) {
		fx := newFixture(t)
		fx.ts.failServ = true
		if _, err := fx.m.Share(context.Background(), port); !errors.Is(err, ErrTailscaleUnavailable) {
			t.Fatal(err)
		}
		// Nothing stays open or on the list.
		if len(fx.m.shares) != 0 || len(fx.m.load().Live) != 0 {
			t.Fatalf("leftovers: %v %v", fx.m.shares, fx.m.load().Live)
		}
	})
}

func TestIdleShareIsClosedAndActiveOneIsNot(t *testing.T) {
	fx := newFixture(t)
	idle, busy := page(t), page(t)
	a, err := fx.m.Share(context.Background(), idle)
	if err != nil {
		t.Fatal(err)
	}
	b, err := fx.m.Share(context.Background(), busy)
	if err != nil {
		t.Fatal(err)
	}
	fx.clock.advance(DefaultIdleTimeout - time.Minute)
	if n := fx.m.ReapIdle(context.Background()); n != 0 {
		t.Fatalf("closed %d shares before the timeout", n)
	}
	fx.m.shares[busy].active.Add(1) // a request, or a WebSocket, is open
	fx.clock.advance(2 * time.Minute)
	if n := fx.m.ReapIdle(context.Background()); n != 1 {
		t.Fatalf("closed %d shares, want 1", n)
	}
	table := fx.ts.snapshot()
	if _, still := table[a.HTTPSPort]; still {
		t.Error("idle share still served")
	}
	if _, still := table[b.HTTPSPort]; !still {
		t.Error("share with an open request was closed")
	}
	fx.m.shares[busy].active.Add(-1)
	fx.clock.advance(DefaultIdleTimeout)
	if n := fx.m.ReapIdle(context.Background()); n != 1 || len(fx.ts.snapshot()) != 0 {
		t.Fatalf("after the request ended: closed %d, table %v", n, fx.ts.snapshot())
	}
}

func TestRequestsKeepAShareOpen(t *testing.T) {
	fx := newFixture(t)
	port := page(t)
	res, err := fx.m.Share(context.Background(), port)
	if err != nil {
		t.Fatal(err)
	}
	proxy := fx.ts.snapshot()[res.HTTPSPort]
	fx.clock.advance(DefaultIdleTimeout - time.Minute)
	resp, err := http.Get("http://127.0.0.1:" + strconv.Itoa(proxy) + "/")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	fx.clock.advance(DefaultIdleTimeout - time.Minute)
	if n := fx.m.ReapIdle(context.Background()); n != 0 {
		t.Fatal("a share that was just used was closed")
	}
}

func TestCleanupRemovesOnlyAyosOwnLeftovers(t *testing.T) {
	fx := newFixture(t)
	port := page(t)
	res, err := fx.m.Share(context.Background(), port)
	if err != nil {
		t.Fatal(err)
	}
	ours := fx.ts.snapshot()[res.HTTPSPort]
	// A foreign entry on another port, and one on OUR https port with another
	// proxy would look alike by port; only the exact pair counts.
	fx.ts.entries[443] = 4322
	fx.ts.entries[8444] = 13000

	// Ayo crashes: the state file stays, the entry stays.
	crashed := fx.build(nil, nil)
	crashed.Cleanup(context.Background())
	table := fx.ts.snapshot()
	if _, left := table[res.HTTPSPort]; left {
		t.Error("own leftover was not removed")
	}
	if table[443] != 4322 || table[8444] != 13000 {
		t.Errorf("foreign entries changed: %v", table)
	}
	if live := crashed.load().Live; len(live) != 0 {
		t.Errorf("live list not emptied: %v", live)
	}

	// Same https port now belongs to somebody else with another proxy: untouched.
	fx.m.CloseAll(context.Background())
	fx.ts.entries[res.HTTPSPort] = ours + 1
	fx.m.save(state{Live: []liveEntry{{HTTPSPort: res.HTTPSPort, ProxyPort: ours}}})
	fx.build(nil, nil).Cleanup(context.Background())
	if fx.ts.snapshot()[res.HTTPSPort] != ours+1 {
		t.Error("someone else's entry on our old port was removed")
	}
}

func TestCleanupKeepsRecordWhenTailscaleIsDown(t *testing.T) {
	fx := newFixture(t)
	fx.m.save(state{Live: []liveEntry{{HTTPSPort: 23000, ProxyPort: 40000}}})
	fx.ts.entries[23000] = 40000
	fx.ts.down = true
	fx.build(nil, nil).Cleanup(context.Background())
	if live := fx.m.load().Live; len(live) != 1 {
		t.Fatalf("record lost while tailscale was down: %v", live)
	}
	fx.ts.down = false
	fx.build(nil, nil).Cleanup(context.Background())
	if len(fx.ts.snapshot()) != 0 || len(fx.m.load().Live) != 0 {
		t.Fatalf("not cleaned once tailscale was back: %v %v", fx.ts.snapshot(), fx.m.load().Live)
	}
}

func TestCloseAllKeepsRecordWhenTailscaleIsDown(t *testing.T) {
	fx := newFixture(t)
	port := page(t)
	res, err := fx.m.Share(context.Background(), port)
	if err != nil {
		t.Fatal(err)
	}
	fx.ts.down = true
	fx.m.CloseAll(context.Background())
	live := fx.m.load().Live
	if len(live) != 1 || live[0].HTTPSPort != res.HTTPSPort {
		t.Fatalf("live %v", live)
	}
	if len(fx.m.shares) != 0 {
		t.Fatal("share still open")
	}
}

func TestStateFileHoldsOnlyPortNumbers(t *testing.T) {
	fx := newFixture(t)
	port := page(t)
	if _, err := fx.m.Share(context.Background(), port); err != nil {
		t.Fatal(err)
	}
	var st state
	if b := mustRead(t, fx.path); json.Unmarshal(b, &st) != nil || len(st.Ports) != 1 || len(st.Live) != 1 {
		t.Fatalf("state %s", mustRead(t, fx.path))
	}
}

func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestShareRefusesAyoPortRanges(t *testing.T) {
	fx := newFixture(t)
	fx.m.cfg.RefusedRanges = [][2]int{{41000, 48999}}
	for _, p := range []int{41000, 45000, 48999} {
		if _, err := fx.m.Share(context.Background(), p); !errors.Is(err, ErrPortRefused) {
			t.Errorf("port %d: %v, want ErrPortRefused", p, err)
		}
	}
	if len(fx.ts.calls) != 0 {
		t.Errorf("tailscale called: %v", fx.ts.calls)
	}
}

// A leftover of a crashed run that Cleanup has not removed (or could not) stays
// on the list while this run opens and closes shares.
func TestLeftoversSurviveOpeningAndClosingShares(t *testing.T) {
	fx := newFixture(t)
	leftover := liveEntry{HTTPSPort: 23999, ProxyPort: 40999}
	fx.ts.entries[leftover.HTTPSPort] = leftover.ProxyPort
	fx.m.save(state{Live: []liveEntry{leftover}})
	port := page(t)

	res, err := fx.m.Share(context.Background(), port)
	if err != nil {
		t.Fatal(err)
	}
	if live := fx.m.load().Live; len(live) != 2 || !containsEntry(live, leftover) {
		t.Fatalf("after share: %v", live)
	}
	fx.m.CloseAll(context.Background())
	if live := fx.m.load().Live; len(live) != 1 || live[0] != leftover {
		t.Fatalf("after close: %v", live)
	}
	// A close that fails keeps its own record next to the leftover.
	if _, err := fx.m.Share(context.Background(), port); err != nil {
		t.Fatal(err)
	}
	fx.ts.down = true
	fx.m.CloseAll(context.Background())
	if live := fx.m.load().Live; len(live) != 2 || !containsEntry(live, leftover) {
		t.Fatalf("after failed close: %v", live)
	}
	fx.ts.down = false

	// A share that fails to start takes only its own record back.
	fx.ts.failServ = true
	if _, err := fx.m.Share(context.Background(), port); err == nil {
		t.Fatal("share should fail")
	}
	if live := fx.m.load().Live; !containsEntry(live, leftover) {
		t.Fatalf("after failed share: %v", live)
	}
	fx.ts.failServ = false

	// Cleanup in a later run still finds and removes the leftover.
	fx.build(nil, nil).Cleanup(context.Background())
	if _, still := fx.ts.snapshot()[leftover.HTTPSPort]; still {
		t.Error("leftover serve entry was never removed")
	}
	if live := fx.m.load().Live; len(live) != 0 {
		t.Errorf("list after cleanup: %v", live)
	}
	_ = res
}

func containsEntry(live []liveEntry, e liveEntry) bool {
	for _, x := range live {
		if x == e {
			return true
		}
	}
	return false
}
