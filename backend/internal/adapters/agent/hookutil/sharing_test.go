package hookutil

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"
	"time"
)

func TestRenameRetryingWaitsBrieflyForAWindowsSharingViolationOnly(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("sharing violations are a Windows matter")
	}
	busy := &os.LinkError{Op: "rename", Err: syscall.Errno(32)}
	calls, slept := 0, 0
	err := renameRetrying("a", "b", func(string, string) error {
		calls++
		if calls < 4 {
			return busy
		}
		return nil
	}, func(time.Duration) { slept++ })
	if err != nil || calls != 4 || slept != 3 {
		t.Fatalf("err=%v calls=%d slept=%d", err, calls, slept)
	}
	// A process that never lets go: bounded, then the error.
	calls = 0
	err = renameRetrying("a", "b", func(string, string) error { calls++; return busy }, func(time.Duration) {})
	if !errors.Is(err, syscall.Errno(32)) || calls != renameAttempts {
		t.Fatalf("err=%v calls=%d", err, calls)
	}
	// Any other error is not retried.
	calls = 0
	other := errors.New("no such file")
	err = renameRetrying("a", "b", func(string, string) error { calls++; return other }, func(time.Duration) { t.Fatal("must not wait") })
	if !errors.Is(err, other) || calls != 1 {
		t.Fatalf("err=%v calls=%d", err, calls)
	}
}

func TestAtomicWriteStillWritesAndReplaces(t *testing.T) {
	path := filepath.Join(t.TempDir(), "f.json")
	for _, content := range []string{"one", "two"} {
		if err := AtomicWriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if got, _ := os.ReadFile(path); string(got) != content {
			t.Fatalf("got %q", got)
		}
	}
}
