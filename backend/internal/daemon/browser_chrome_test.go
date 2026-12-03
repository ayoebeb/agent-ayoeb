package daemon

import (
	"context"
	"encoding/json"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserchrome"
	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
)

// A native host launched just before removal must not take the bridge after it.
func TestRemoveChromeRefusesAPendingHello(t *testing.T) {
	root := t.TempDir()
	userData := filepath.Join(root, "Brave")
	if err := os.MkdirAll(userData, 0o700); err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.DiscardHandler)
	mode := &chromeMode{
		broker: browserruntime.New(log),
		installer: browserchrome.Installer{
			Paths:      browserchrome.NewPaths(filepath.Join(root, "data")),
			Executable: filepath.Join(root, "ao"),
			// A manifest directory, so no test touches the registry.
			Browsers: []browserchrome.Browser{{ID: browserchrome.BrowserBrave, Name: "Brave", Channels: []browserchrome.Channel{
				{UserDataDir: userData, HostsDir: filepath.Join(userData, "NativeMessagingHosts")},
			}}},
		},
		log: log,
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = mode.broker.Serve(ctx, ln) }()

	dial := func() net.Conn {
		conn, err := net.Dial("tcp", ln.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.Close() })
		if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
			t.Fatal(err)
		}
		return conn
	}
	hello := func(conn net.Conn) (string, string) {
		if err := json.NewEncoder(conn).Encode(map[string]any{"type": "hello", "version": browserruntime.ProtocolVersion}); err != nil {
			t.Fatal(err)
		}
		var reply struct {
			Type  string                       `json:"type"`
			Error *browserruntime.CommandError `json:"error"`
		}
		if err := json.NewDecoder(conn).Decode(&reply); err != nil {
			t.Fatal(err)
		}
		if reply.Error == nil {
			return reply.Type, ""
		}
		return reply.Type, reply.Error.Code
	}

	if _, err := mode.SetupChrome(); err != nil {
		t.Fatal(err)
	}
	pending := dial()
	if _, err := mode.RemoveChrome(); err != nil {
		t.Fatal(err)
	}
	if kind, code := hello(pending); kind != "hello-rejected" || code != "BROWSER_CHROME_NOT_SET_UP" {
		t.Fatalf("pending hello = %s %s", kind, code)
	}
	if mode.broker.Status().Connected {
		t.Fatal("a runtime is connected after removal")
	}

	if _, err := mode.SetupChrome(); err != nil {
		t.Fatal(err)
	}
	if kind, code := hello(dial()); kind != "hello-ok" {
		t.Fatalf("hello after setting up again = %s %s", kind, code)
	}
}
