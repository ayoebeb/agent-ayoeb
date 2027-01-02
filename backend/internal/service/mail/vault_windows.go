//go:build windows

package mail

import (
	"errors"
	"math"
	"unsafe"

	"golang.org/x/sys/windows"
)

// SystemVault seals with Windows DPAPI: only the same Windows user on the same
// machine can open what it sealed.
func SystemVault() Vault { return dpapiVault{} }

type dpapiVault struct{}

// purpose binds a sealed value to this use, so it does not open anywhere else.
var purpose = []byte("ayo-mail")

func blob(b []byte) (*windows.DataBlob, error) {
	if len(b) > math.MaxInt32 {
		return nil, errors.New("value too large")
	}
	out := &windows.DataBlob{Size: uint32(len(b))} //nolint:gosec // bounded above by math.MaxInt32
	if len(b) > 0 {
		out.Data = &b[0]
	}
	return out, nil
}

func (dpapiVault) Seal(plain []byte) ([]byte, error) {
	in, err := blob(plain)
	if err != nil {
		return nil, err
	}
	entropy, err := blob(purpose)
	if err != nil {
		return nil, err
	}
	var out windows.DataBlob
	if err := windows.CryptProtectData(in, nil, entropy, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
		return nil, err
	}
	defer func() { _, _ = windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data))) }() //nolint:gosec // reads the block DPAPI returned
	return append([]byte(nil), unsafe.Slice(out.Data, out.Size)...), nil                  //nolint:gosec // reads the block DPAPI returned
}

func (dpapiVault) Open(sealed []byte) ([]byte, error) {
	in, err := blob(sealed)
	if err != nil {
		return nil, err
	}
	entropy, err := blob(purpose)
	if err != nil {
		return nil, err
	}
	var out windows.DataBlob
	if err := windows.CryptUnprotectData(in, nil, entropy, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
		return nil, err
	}
	defer func() { _, _ = windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data))) }() //nolint:gosec // reads the block DPAPI returned
	return append([]byte(nil), unsafe.Slice(out.Data, out.Size)...), nil                  //nolint:gosec // reads the block DPAPI returned
}
