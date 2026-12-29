package process

import (
	"strings"
	"testing"
)

func TestTailBufferKeepsOnlyTheEnd(t *testing.T) {
	buffer := &TailBuffer{Limit: 8}
	for _, chunk := range []string{"first ", "second ", "third\n"} {
		if n, err := buffer.Write([]byte(chunk)); n != len(chunk) || err != nil {
			t.Fatalf("Write(%q) = %d, %v", chunk, n, err)
		}
	}
	if got := buffer.String(); got != "d third" {
		t.Fatalf("tail = %q, want %q", got, "d third")
	}
	if _, err := buffer.Write([]byte(strings.Repeat("x", 100))); err != nil {
		t.Fatal(err)
	}
	if got := buffer.String(); got != "xxxxxxxx" {
		t.Fatalf("tail after an oversized write = %q", got)
	}
}

func TestTailBufferDropsACutRune(t *testing.T) {
	buffer := &TailBuffer{Limit: 4}
	_, _ = buffer.Write([]byte("aéén"))
	if got := buffer.String(); got != "én" {
		t.Fatalf("tail = %q, want the cut rune dropped", got)
	}
}
