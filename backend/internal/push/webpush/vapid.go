package webpush

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/url"
	"os"
	"path/filepath"
	"time"
)

// Keys is the daemon's VAPID key pair (RFC 8292): the one identity every push
// service sees this daemon under. The private half never leaves the daemon.
type Keys struct {
	priv *ecdsa.PrivateKey
	pub  []byte // uncompressed point, as the browser wants it
}

// KeysPath is where the key pair is kept under the data dir.
func KeysPath(dataDir string) string { return filepath.Join(dataDir, "mobile", "webpush-vapid.json") }

type keysFile struct {
	Private string `json:"private"`
}

var b64 = base64.RawURLEncoding

// LoadOrCreateKeys reads the key pair at path, or creates and saves a new one.
// The file is private to the owner of the data dir (0600).
func LoadOrCreateKeys(path string) (*Keys, error) {
	raw, err := os.ReadFile(path)
	switch {
	case err == nil:
		var f keysFile
		if err := json.Unmarshal(raw, &f); err != nil {
			return nil, errors.New("webpush: the key file cannot be read")
		}
		d, err := b64.DecodeString(f.Private)
		if err != nil {
			return nil, errors.New("webpush: the key file cannot be read")
		}
		return keysFromScalar(d)
	case !os.IsNotExist(err):
		return nil, fmt.Errorf("webpush: read keys: %w", err)
	}
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("webpush: generate keys: %w", err)
	}
	ec, err := priv.ECDH()
	if err != nil {
		return nil, err
	}
	out, err := json.Marshal(keysFile{Private: b64.EncodeToString(ec.Bytes())})
	if err != nil {
		return nil, err
	}
	if err := writeFileAtomic(path, out); err != nil {
		return nil, fmt.Errorf("webpush: save keys: %w", err)
	}
	return keysFromScalar(ec.Bytes())
}

func keysFromScalar(d []byte) (*Keys, error) {
	ec, err := ecdh.P256().NewPrivateKey(d)
	if err != nil {
		return nil, errors.New("webpush: the key file holds no valid key")
	}
	pub := ec.PublicKey().Bytes()
	priv := &ecdsa.PrivateKey{PublicKey: ecdsa.PublicKey{Curve: elliptic.P256()}}
	priv.D = new(big.Int).SetBytes(d)
	priv.X, priv.Y = elliptic.P256().ScalarBaseMult(d)
	return &Keys{priv: priv, pub: pub}, nil
}

// PublicKey is the application server key a browser subscribes with (base64url).
func (k *Keys) PublicKey() string { return b64.EncodeToString(k.pub) }

// authorization builds the RFC 8292 header for a push service: a signed token
// naming the service's origin, valid for twelve hours, plus the public key.
func (k *Keys) authorization(endpoint, subject string, now time.Time) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", errors.New("webpush: bad endpoint")
	}
	header := b64.EncodeToString([]byte(`{"typ":"JWT","alg":"ES256"}`))
	claims, err := json.Marshal(map[string]any{
		"aud": u.Scheme + "://" + u.Host,
		"exp": now.Add(12 * time.Hour).Unix(),
		"sub": subject,
	})
	if err != nil {
		return "", err
	}
	signing := header + "." + b64.EncodeToString(claims)
	digest := sha256.Sum256([]byte(signing))
	r, s, err := ecdsa.Sign(rand.Reader, k.priv, digest[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return "vapid t=" + signing + "." + b64.EncodeToString(sig) + ", k=" + b64.EncodeToString(k.pub), nil
}

// writeFileAtomic writes data to path through a temporary file so a crash never
// leaves half a file, creating the folder and keeping the file owner-only.
func writeFileAtomic(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name) //nolint:errcheck // best effort after a rename
	if err := os.Chmod(name, 0o600); err != nil {
		tmp.Close() //nolint:errcheck,gosec // the write already failed
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close() //nolint:errcheck,gosec // the write already failed
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}
