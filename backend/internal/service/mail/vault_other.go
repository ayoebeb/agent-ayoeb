//go:build !windows

package mail

// SystemVault has no safe storage off Windows yet: it refuses, so a sign-in is
// never kept in plain text.
func SystemVault() Vault { return noVault{} }

type noVault struct{}

func (noVault) Seal([]byte) ([]byte, error) { return nil, ErrNoSecureStorage }
func (noVault) Open([]byte) ([]byte, error) { return nil, ErrNoSecureStorage }
