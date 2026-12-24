package mobilebridge

import (
	"context"
	"errors"
	"strings"
	"testing"
)

const atStatus = `{"TCP":{"443":{"HTTPS":true},"23000":{"HTTPS":true}},"Web":{"h.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:4322"}}},"h.ts.net:23000":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:40000"}}}}}`

func atRunner(calls *[]string) TailscaleRunner {
	return func(_ context.Context, args ...string) ([]byte, error) {
		if len(args) == 3 && args[1] == "status" {
			return []byte(atStatus), nil
		}
		*calls = append(*calls, strings.Join(args, " "))
		return nil, nil
	}
}

func TestApplyAtNeverReplacesAnotherEntry(t *testing.T) {
	var calls []string
	s := &Serve{Run: atRunner(&calls)}
	if err := s.ApplyAt(context.Background(), 443, 50000); !errors.Is(err, ErrServePortTaken) {
		t.Fatalf("443: %v", err)
	}
	if err := s.ApplyAt(context.Background(), 23000, 50000); !errors.Is(err, ErrServePortTaken) {
		t.Fatalf("23000 with another proxy: %v", err)
	}
	if err := s.ApplyAt(context.Background(), 23000, 40000); err != nil {
		t.Fatalf("same pair is reused: %v", err)
	}
	if len(calls) != 0 {
		t.Fatalf("serve was changed: %v", calls)
	}
	if err := s.ApplyAt(context.Background(), 24000, 50000); err != nil || len(calls) != 1 || calls[0] != "serve --bg --https=24000 http://127.0.0.1:50000" {
		t.Fatalf("new entry: %v %v", err, calls)
	}
}

func TestClearAtOnlyRemovesTheExactPair(t *testing.T) {
	var calls []string
	s := &Serve{Run: atRunner(&calls)}
	_ = s.ClearAt(context.Background(), 443, 40000)   // right port, wrong proxy
	_ = s.ClearAt(context.Background(), 23000, 4322)  // wrong port for this proxy
	_ = s.ClearAt(context.Background(), 24000, 40000) // no entry
	if len(calls) != 0 {
		t.Fatalf("removed something that is not ours: %v", calls)
	}
	if err := s.ClearAt(context.Background(), 23000, 40000); err != nil || len(calls) != 1 || calls[0] != "serve --https=23000 off" {
		t.Fatalf("own entry: %v %v", err, calls)
	}
}
