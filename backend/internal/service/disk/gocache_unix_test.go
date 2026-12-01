//go:build !windows

package disk

import (
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// A FIFO named README is never opened: opening it would wait for a writer and
// stall the whole report.
func TestGoCacheBlockDoesNotOpenAFifoReadme(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "gocache")
	goCache(t, dir)
	readme := filepath.Join(dir, "README")
	if err := removeFile(readme); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(readme, 0o600); err != nil {
		t.Skipf("no fifos here: %v", err)
	}
	done := make(chan string, 1)
	go func() { done <- GoCacheBlock(dir) }()
	select {
	case why := <-done:
		if why == "" {
			t.Fatal("a FIFO README was accepted")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("GoCacheBlock blocked on a FIFO README")
	}
}
