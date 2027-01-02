package mail

import (
	"bytes"
	"errors"
	"runtime"
	"testing"
)

func TestTheSystemVaultSealsForThisUserOrRefuses(t *testing.T) {
	v := SystemVault()
	sealed, err := v.Seal([]byte("geheim"))
	if runtime.GOOS != "windows" {
		if !errors.Is(err, ErrNoSecureStorage) {
			t.Fatalf("off Windows nothing may be stored in plain text, got %v", err)
		}
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(sealed, []byte("geheim")) {
		t.Fatal("the sealed value must not contain the secret")
	}
	plain, err := v.Open(sealed)
	if err != nil || string(plain) != "geheim" {
		t.Fatalf("open = %q, %v", plain, err)
	}
	if _, err := v.Open([]byte("not sealed by us")); err == nil {
		t.Fatal("a value that was not sealed here must not open")
	}
}

// fakeVault is a reversible stand-in for tests, and proves nothing is stored as plain text.
type fakeVault struct{}

func (fakeVault) Seal(b []byte) ([]byte, error) { return append([]byte("sealed:"), reverse(b)...), nil }
func (fakeVault) Open(b []byte) ([]byte, error) {
	if !bytes.HasPrefix(b, []byte("sealed:")) {
		return nil, errors.New("not sealed")
	}
	return reverse(b[len("sealed:"):]), nil
}

func reverse(b []byte) []byte {
	out := make([]byte, len(b))
	for i := range b {
		out[len(b)-1-i] = b[i]
	}
	return out
}
