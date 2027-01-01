//go:build windows

package liveserver

import (
	"context"
	"encoding/binary"
	"net"
	"os"
	"sort"
	"strconv"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

func TestParseTCPTableOwnerPIDReadsRows(t *testing.T) {
	buf := make([]byte, 4+2*mibTCPRowOwnerPIDWordCount*4)
	binary.LittleEndian.PutUint32(buf, 2)
	row := func(i int, addr [4]byte, port uint16, pid uint32) {
		base := 4 + i*mibTCPRowOwnerPIDWordCount*4
		binary.LittleEndian.PutUint32(buf[base+4:], binary.LittleEndian.Uint32(addr[:]))
		// Network byte order: the high byte of the port comes first in memory.
		buf[base+8], buf[base+9] = byte(port>>8), byte(port)
		binary.LittleEndian.PutUint32(buf[base+20:], pid)
	}
	row(0, [4]byte{127, 0, 0, 1}, 5173, 4242)
	row(1, [4]byte{0, 0, 0, 0}, 3000, 7)

	got := parseTCPTableOwnerPID(buf)
	want := []Listener{{PID: 4242, Port: 5173, Addr: "127.0.0.1"}, {PID: 7, Port: 3000, Addr: "0.0.0.0"}}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("parseTCPTableOwnerPID = %+v, want %+v", got, want)
	}
}

func TestParseTCPTableOwnerPIDRefusesATruncatedTable(t *testing.T) {
	buf := make([]byte, 4+mibTCPRowOwnerPIDWordCount*4)
	binary.LittleEndian.PutUint32(buf, 3) // claims three rows, holds one
	if got := parseTCPTableOwnerPID(buf); got != nil {
		t.Fatalf("truncated table parsed as %+v, want nothing", got)
	}
	if got := parseTCPTableOwnerPID(nil); got != nil {
		t.Fatalf("empty buffer parsed as %+v, want nothing", got)
	}
}

func TestNativeListenersSeesALocalListener(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	port := ln.Addr().(*net.TCPAddr).Port

	listeners, ok := nativeListeners()
	if !ok {
		t.Fatal("nativeListeners failed")
	}
	want := Listener{PID: os.Getpid(), Port: port, Addr: "127.0.0.1"}
	for _, l := range listeners {
		if l == want {
			return
		}
	}
	t.Fatalf("listener %+v not in the native table (%d entries)", want, len(listeners))
}

// The native table must say what `netstat -ano -p TCP` says. Sockets can open
// or close between the two reads, so a difference is only a failure if it
// persists across a few tries.
func TestNativeListenersMatchNetstat(t *testing.T) {
	keys := func(ls []Listener) []string {
		out := make([]string, 0, len(ls))
		for _, l := range ls {
			out = append(out, l.Addr+"|"+strconv.Itoa(l.Port)+"|"+strconv.Itoa(l.PID))
		}
		sort.Strings(out)
		return out
	}
	var lastNative, lastNetstat []string
	for range 5 {
		out, err := process.CommandContext(context.Background(), "netstat", "-ano", "-p", "TCP").Output()
		if err != nil {
			t.Skipf("netstat unavailable: %v", err)
		}
		native, ok := nativeListeners()
		if !ok {
			t.Fatal("nativeListeners failed")
		}
		lastNative, lastNetstat = keys(native), keys(ParseNetstat(string(out)))
		if equalStrings(lastNative, lastNetstat) {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("native listeners differ from netstat:\nnative:  %v\nnetstat: %v", lastNative, lastNetstat)
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// BenchmarkListLiveServers is the whole GET /live-servers read with the real
// process table, once over the old netstat listing and once over the native one.
func BenchmarkListLiveServers(b *testing.B) {
	netstat := func(ctx context.Context) ([]Listener, error) {
		out, err := process.CommandContext(ctx, "netstat", "-ano", "-p", "TCP").Output()
		if err != nil {
			return nil, err
		}
		return ParseNetstat(string(out)), nil
	}
	for name, listeners := range map[string]func(context.Context) ([]Listener, error){"netstat": netstat, "native": SystemListeners} {
		b.Run(name, func(b *testing.B) {
			svc := New(Deps{
				Managed: &fakeManaged{},
				Sessions: func(context.Context, domain.ProjectID) ([]Session, error) {
					return []Session{{ID: "s", RootPIDs: []int{os.Getpid()}}}, nil
				},
				Listeners: listeners,
				Table:     func(ctx context.Context) (*procmem.Table, error) { return procmem.Snapshot(ctx, nil) },
				OwnPID:    -1,
			})
			b.ReportAllocs()
			for range b.N {
				if _, err := svc.List(context.Background(), "p"); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkListenersNative(b *testing.B) {
	b.ReportAllocs()
	for range b.N {
		if _, ok := nativeListeners(); !ok {
			b.Fatal("nativeListeners failed")
		}
	}
}

func BenchmarkListenersNetstat(b *testing.B) {
	b.ReportAllocs()
	for range b.N {
		out, err := process.CommandContext(context.Background(), "netstat", "-ano", "-p", "TCP").Output()
		if err != nil {
			b.Fatal(err)
		}
		_ = ParseNetstat(string(out))
	}
}
