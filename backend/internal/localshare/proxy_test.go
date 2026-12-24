package localshare

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func portOfListener(t *testing.T, ln net.Listener) int {
	t.Helper()
	return ln.Addr().(*net.TCPAddr).Port
}

// proxyFor serves newProxy in front of the given upstream port on loopback.
func proxyFor(t *testing.T, target int) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(newProxy(target, dialLoopback))
	t.Cleanup(srv.Close)
	return srv
}

func upstream(t *testing.T, h http.Handler) (int, func()) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h}
	go func() { _ = srv.Serve(ln) }()
	return portOfListener(t, ln), func() { _ = srv.Close() }
}

func TestProxyRewritesHostOriginAndReferer(t *testing.T) {
	var got http.Header
	var gotHost string
	port, stop := upstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got, gotHost = r.Header.Clone(), r.Host
		_, _ = io.WriteString(w, "ok")
	}))
	defer stop()
	p := proxyFor(t, port)
	local := "localhost:" + strconv.Itoa(port)
	public := "pc.tail1234.ts.net:23000"

	req, _ := http.NewRequest(http.MethodGet, p.URL+"/login?next=%2Fa", nil)
	req.Host = public
	req.Header.Set("X-Forwarded-Host", public)
	req.Header.Set("Origin", "https://"+public)
	req.Header.Set("Referer", "https://"+public+"/dash?x=1")
	req.Header.Set("Cookie", "sid=abc")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()

	if gotHost != local {
		t.Errorf("Host = %q, want %q", gotHost, local)
	}
	if v := got.Get("X-Forwarded-Host"); v != local {
		t.Errorf("X-Forwarded-Host = %q, want %q", v, local)
	}
	if v := got.Get("Origin"); v != "http://"+local {
		t.Errorf("Origin = %q", v)
	}
	if v := got.Get("Referer"); v != "http://"+local+"/dash?x=1" {
		t.Errorf("Referer = %q", v)
	}
	if v := got.Get("Cookie"); v != "sid=abc" {
		t.Errorf("Cookie = %q, want it passed through", v)
	}
}

func TestProxyLeavesForeignOriginAlone(t *testing.T) {
	var got http.Header
	port, stop := upstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { got = r.Header.Clone() }))
	defer stop()
	p := proxyFor(t, port)
	req, _ := http.NewRequest(http.MethodPost, p.URL+"/", strings.NewReader("x"))
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("Referer", "https://evil.example/page")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if got.Get("Origin") != "https://evil.example" || got.Get("Referer") != "https://evil.example/page" {
		t.Errorf("foreign origin changed: %v", got)
	}
}

func TestRewriteOrigin(t *testing.T) {
	public := map[string]bool{"pc.ts.net:23000": true}
	local := "localhost:3000"
	cases := []struct{ header, in, want string }{
		{"Origin", "https://pc.ts.net:23000", "http://localhost:3000"},
		{"Origin", "https://PC.ts.net:23000", "http://localhost:3000"},
		{"Origin", "null", "null"},
		{"Origin", "https://other.ts.net:23000", "https://other.ts.net:23000"},
		{"Referer", "https://pc.ts.net:23000/a/b?c=d#frag", "http://localhost:3000/a/b?c=d"},
		{"Referer", "https://pc.ts.net:23000", "http://localhost:3000"},
		{"Referer", "not a url %%", "not a url %%"},
	}
	for _, c := range cases {
		if got := rewriteOrigin(c.header, c.in, public, local); got != c.want {
			t.Errorf("%s %q = %q, want %q", c.header, c.in, got, c.want)
		}
	}
}

func TestMapLocation(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"http://localhost:3000/login?next=%2Fa#x", "/login?next=%2Fa#x"},
		{"http://127.0.0.1:3000/", "/"},
		{"http://[::1]:3000", "/"},
		{"https://localhost:3000/secure", "/secure"},
		{"/relative", "/relative"},
		{"relative", "relative"},
		{"http://localhost:4000/other", "http://localhost:4000/other"},
		{"https://accounts.example.com/oauth", "https://accounts.example.com/oauth"},
		{"mailto:a@b.c", "mailto:a@b.c"},
		{"http://localhost/", "http://localhost/"},
	}
	for _, c := range cases {
		if got := mapLocation(c.in, 3000); got != c.want {
			t.Errorf("mapLocation(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestProxyMapsRedirectAndCookies(t *testing.T) {
	var port int
	var stop func()
	port, stop = upstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Set-Cookie", "sid=1; Path=/; Domain=localhost; HttpOnly")
		w.Header().Add("Set-Cookie", "theme=dark; Path=/")
		w.Header().Set("Location", fmt.Sprintf("http://localhost:%d/dashboard?a=1", port))
		w.WriteHeader(http.StatusFound)
	}))
	defer stop()
	p := proxyFor(t, port)
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Get(p.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if loc := res.Header.Get("Location"); loc != "/dashboard?a=1" {
		t.Errorf("Location = %q", loc)
	}
	cookies := res.Header.Values("Set-Cookie")
	if len(cookies) != 2 || cookies[0] != "sid=1; Path=/; HttpOnly" || cookies[1] != "theme=dark; Path=/" {
		t.Errorf("cookies = %q", cookies)
	}
}

func TestProxyUnreachablePage(t *testing.T) {
	ln, _ := net.Listen("tcp4", "127.0.0.1:0")
	closed := portOfListener(t, ln)
	_ = ln.Close()
	p := proxyFor(t, closed)
	res, err := http.Get(p.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusBadGateway || string(body) != unreachableText {
		t.Errorf("got %d %q", res.StatusCode, body)
	}
}

func TestProxyReachesIPv6OnlyServer(t *testing.T) {
	ln, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skip("no IPv6 loopback on this machine")
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "v6") })}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()
	p := proxyFor(t, portOfListener(t, ln))
	res, err := http.Get(p.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if string(body) != "v6" {
		t.Errorf("body = %q", body)
	}
}

// A WebSocket (hot reload) crosses the proxy with the rewritten Host and Origin.
func TestProxyPassesWebSocket(t *testing.T) {
	seen := make(chan [2]string, 1)
	port, stop := upstream(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- [2]string{r.Host, r.Header.Get("Origin")}
		conn, rw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
		_ = rw.Flush()
		buf := make([]byte, 4)
		if _, err := io.ReadFull(rw, buf); err == nil {
			_, _ = conn.Write(append([]byte("echo:"), buf...))
		}
	}))
	defer stop()
	p := proxyFor(t, port)
	conn, err := net.Dial("tcp", strings.TrimPrefix(p.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	public := "pc.ts.net:23000"
	_, _ = fmt.Fprintf(conn, "GET /ws HTTP/1.1\r\nHost: %s\r\nOrigin: https://%s\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n", public, public)
	br := bufio.NewReader(conn)
	status, err := br.ReadString('\n')
	if err != nil || !strings.Contains(status, "101") {
		t.Fatalf("status %q err %v", status, err)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if line == "\r\n" {
			break
		}
	}
	_, _ = conn.Write([]byte("ping"))
	reply := make([]byte, len("echo:ping"))
	if _, err := io.ReadFull(br, reply); err != nil || string(reply) != "echo:ping" {
		t.Fatalf("reply %q err %v", reply, err)
	}
	select {
	case s := <-seen:
		if s[0] != "localhost:"+strconv.Itoa(port) || s[1] != "http://localhost:"+strconv.Itoa(port) {
			t.Errorf("upstream saw host %q origin %q", s[0], s[1])
		}
	default:
		t.Error("upstream never saw the upgrade")
	}
}

func TestDialLoopbackClosedPortFails(t *testing.T) {
	ln, _ := net.Listen("tcp4", "127.0.0.1:0")
	port := portOfListener(t, ln)
	_ = ln.Close()
	if c, err := dialLoopback(context.Background(), port); err == nil {
		_ = c.Close()
		t.Fatal("dial to a closed port succeeded")
	}
}
