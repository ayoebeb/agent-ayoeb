package process

import (
	"strings"
	"sync"
)

// TailBuffer is an io.Writer that keeps only the last Limit bytes written, so
// a child's stderr can explain its exit without a verbose one growing memory.
// Set Limit before the first write. It is safe for concurrent use.
type TailBuffer struct {
	Limit int

	mu   sync.Mutex
	data []byte
}

func (b *TailBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.data = append(b.data, p...)
	if extra := len(b.data) - b.Limit; extra > 0 {
		b.data = append(b.data[:0], b.data[extra:]...)
	}
	return len(p), nil
}

// String returns the kept output as trimmed, valid UTF-8.
func (b *TailBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return strings.TrimSpace(strings.ToValidUTF8(string(b.data), ""))
}
