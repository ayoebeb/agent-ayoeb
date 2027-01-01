// Package webpush sends standard Web Push messages (RFC 8030) from the daemon
// to a phone's browser: VAPID identification (RFC 8292) and the aes128gcm
// content encoding (RFC 8291 over RFC 8188). There is no push company in
// between: the daemon talks to the push service the browser itself named
// (Apple, Google, Mozilla or Microsoft), and only to those.
//
// Keys and subscriptions live under the data dir and are never logged or
// returned by an API, except the public VAPID key a browser needs to subscribe.
package webpush

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
)

const (
	// authSecretSize is the size of the browser's authentication secret.
	authSecretSize = 16
	// p256PointSize is an uncompressed P-256 point.
	p256PointSize = 65
	// saltSize is the random salt of every message.
	saltSize = 16
	// recordSize is the RFC 8188 record size we announce. A push service accepts
	// 4096 bytes of body, so a message is always one record.
	recordSize = 4096
	// headerSize is what precedes the ciphertext (RFC 8188 section 2.1, RFC 8291
	// section 4): salt, record size, key id length and the 65-byte sender key.
	headerSize = saltSize + 4 + 1 + p256PointSize
	// MaxPayload is the longest plaintext one message can carry. The push
	// service's 4096 bytes cover the whole body, so the header, the delimiter
	// byte and the 16-byte authentication tag come off it: 4096 - 86 - 1 - 16 =
	// 3993 (RFC 8291 section 4).
	MaxPayload = recordSize - headerSize - 1 - 16
)

// ErrPayloadTooLarge is returned for a payload that does not fit one record.
var ErrPayloadTooLarge = errors.New("webpush: payload too large")

// Encrypt encrypts plaintext for a browser's subscription keys and returns the
// request body (RFC 8188 header plus one record), as RFC 8291 section 3 defines.
// uaPublic is the browser's uncompressed P-256 key (p256dh) and authSecret its
// 16-byte auth secret; both come from the subscription.
func Encrypt(plaintext, uaPublic, authSecret []byte) ([]byte, error) {
	sender, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("webpush: generate key: %w", err)
	}
	salt := make([]byte, saltSize)
	if _, err := rand.Read(salt); err != nil {
		return nil, fmt.Errorf("webpush: generate salt: %w", err)
	}
	return encryptWith(plaintext, uaPublic, authSecret, sender, salt)
}

// encryptWith is Encrypt with the sender's key and the salt given, which a test
// needs to reproduce the example of RFC 8291 section 5.
func encryptWith(plaintext, uaPublic, authSecret []byte, sender *ecdh.PrivateKey, salt []byte) ([]byte, error) {
	if len(plaintext) > MaxPayload {
		return nil, ErrPayloadTooLarge
	}
	if len(authSecret) != authSecretSize {
		return nil, errors.New("webpush: bad auth secret")
	}
	if len(salt) != saltSize {
		return nil, errors.New("webpush: bad salt")
	}
	// NewPublicKey checks that the point is on the curve, which RFC 8291
	// section 7 requires.
	receiver, err := ecdh.P256().NewPublicKey(uaPublic)
	if err != nil {
		return nil, errors.New("webpush: bad receiver key")
	}
	shared, err := sender.ECDH(receiver)
	if err != nil {
		return nil, errors.New("webpush: key agreement failed")
	}
	senderPublic := sender.PublicKey().Bytes()

	// RFC 8291 section 3.4: the input keying material mixes the auth secret and
	// both public keys, so a message cannot be replayed to another subscription.
	prkKey, err := hkdf.Extract(sha256.New, shared, authSecret)
	if err != nil {
		return nil, err
	}
	keyInfo := append(append([]byte("WebPush: info\x00"), uaPublic...), senderPublic...)
	ikm, err := hkdf.Expand(sha256.New, prkKey, string(keyInfo), 32)
	if err != nil {
		return nil, err
	}
	// RFC 8188 section 2.2 and 2.3: content encryption key and nonce.
	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		return nil, err
	}
	cek, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	// 0x02 marks the last (here the only) record.
	record := append(append([]byte(nil), plaintext...), 0x02)
	header := make([]byte, 0, saltSize+4+1+len(senderPublic))
	header = append(header, salt...)
	header = binary.BigEndian.AppendUint32(header, recordSize)
	header = append(header, byte(len(senderPublic)))
	header = append(header, senderPublic...)
	return gcm.Seal(header, nonce, record, nil), nil
}
