// Package mail lets Ayo read the owner's mail, read-only, and tell the owner when
// someone answers a mail they started. It is plain code: no model runs here, and it
// works with the assistant switched off.
package mail

import "errors"

// Vault seals a secret so it can rest in the database: only this user, on this
// machine, can open it again.
type Vault interface {
	Seal(plain []byte) ([]byte, error)
	Open(sealed []byte) ([]byte, error)
}

// ErrNoSecureStorage means this system has no way to keep a secret that is safe
// enough. Nothing is stored in plain text instead: mail is then not read.
var ErrNoSecureStorage = errors.New("this system has no safe place to keep the mail sign-in")
