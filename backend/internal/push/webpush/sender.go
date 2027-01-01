package webpush

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Outcome is what a push service said about one message.
type Outcome string

// The outcomes of one send.
const (
	// Delivered means the push service accepted the message for the phone.
	Delivered Outcome = "delivered"
	// Gone means the subscription no longer exists (404 or 410). It has been removed.
	Gone Outcome = "gone"
	// Failed means anything else; the subscription stays, a later message may work.
	Failed Outcome = "failed"
)

// Urgency is the RFC 8030 urgency of a message.
type Urgency string

// Urgency values.
const (
	UrgencyNormal Urgency = "normal"
	UrgencyHigh   Urgency = "high"
)

// Config builds a Sender.
type Config struct {
	Keys  *Keys
	Store *Store
	// Policy decides which endpoints may be called; nil means the known push services.
	Policy Policy
	// Subject is the VAPID "sub" claim: a contact address of whoever runs this
	// daemon, as a mailto: or https URL.
	Subject string
	// HTTPClient sends the requests; nil means a client with a short timeout that
	// never follows a redirect.
	HTTPClient *http.Client
	Now        func() time.Time
	Log        *slog.Logger
}

// DefaultSubject is used when none is configured: the project's public address,
// not anyone's mailbox.
const DefaultSubject = "https://github.com/aoagents/agent-orchestrator"

// Sender posts encrypted messages to push services.
type Sender struct {
	keys    *Keys
	store   *Store
	policy  Policy
	subject string
	client  *http.Client
	now     func() time.Time
	log     *slog.Logger
}

// NewSender builds a Sender.
func NewSender(c Config) *Sender {
	s := &Sender{keys: c.Keys, store: c.Store, policy: c.Policy, subject: c.Subject, client: c.HTTPClient, now: c.Now, log: c.Log}
	if s.policy == nil {
		s.policy = KnownServices
	}
	if s.subject == "" {
		s.subject = DefaultSubject
	}
	if s.client == nil {
		s.client = &http.Client{Timeout: 15 * time.Second}
	}
	// A push service has no reason to redirect a POST; following one could lead
	// the daemon to an address the allowlist never saw.
	client := *s.client
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	s.client = &client
	if s.now == nil {
		s.now = time.Now
	}
	if s.log == nil {
		s.log = slog.New(slog.DiscardHandler)
	}
	return s
}

// Message is one encrypted delivery. Plain is the text the phone reads.
type Message struct {
	Plain []byte
	// TTL is how long the push service may hold the message for an offline phone.
	TTL     time.Duration
	Urgency Urgency
	// Topic replaces a waiting message with the same topic (up to 32 URL-safe characters).
	Topic string
}

// Send encrypts and posts one message to one subscription. A subscription the
// push service reports as gone (404 or 410) is removed from the store. The
// error never names the endpoint or any key.
func (s *Sender) Send(ctx context.Context, sub Subscription, msg Message) (Outcome, error) {
	if err := s.policy.Allowed(sub.Endpoint); err != nil {
		return Failed, err
	}
	p256dh, err := b64.DecodeString(sub.P256dh)
	if err != nil {
		return Failed, errors.New("webpush: bad subscription key")
	}
	auth, err := b64.DecodeString(sub.Auth)
	if err != nil {
		return Failed, errors.New("webpush: bad subscription secret")
	}
	body, err := Encrypt(msg.Plain, p256dh, auth)
	if err != nil {
		return Failed, err
	}
	authz, err := s.keys.authorization(sub.Endpoint, s.subject, s.now())
	if err != nil {
		return Failed, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, sub.Endpoint, bytes.NewReader(body))
	if err != nil {
		return Failed, errors.New("webpush: bad endpoint")
	}
	ttl := msg.TTL
	if ttl <= 0 {
		ttl = 12 * time.Hour
	}
	req.Header.Set("Authorization", authz)
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("TTL", strconv.FormatInt(int64(ttl/time.Second), 10))
	if msg.Urgency != "" {
		req.Header.Set("Urgency", string(msg.Urgency))
	}
	if msg.Topic != "" {
		req.Header.Set("Topic", msg.Topic)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		// The error of net/http names the address; say only what kind of failure it was.
		if ctx.Err() != nil {
			return Failed, ctx.Err()
		}
		return Failed, &SendError{msg: "webpush: the push service could not be reached"}
	}
	defer resp.Body.Close() //nolint:errcheck // nothing to do when closing a response body fails
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return Delivered, nil
	case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone:
		if _, err := s.store.removeID(sub.ID); err != nil {
			s.log.Warn("webpush: remove a gone subscription", "err", err)
		}
		return Gone, nil
	default:
		return Failed, &SendError{
			Status:     resp.StatusCode,
			RetryAfter: parseRetryAfter(resp.Header.Get("Retry-After"), s.now()),
			msg:        fmt.Sprintf("webpush: the push service answered %d", resp.StatusCode),
		}
	}
}

// SendError is a failed send that says whether trying again can help. It never
// names the endpoint or a key.
type SendError struct {
	// Status is the push service's HTTP status, or 0 when it could not be reached.
	Status int
	// RetryAfter is what the push service asked for in Retry-After, if anything.
	RetryAfter time.Duration
	msg        string
}

func (e *SendError) Error() string { return e.msg }

// Transient reports whether the same message may work later: the push service
// could not be reached, was busy (408, 425, 429) or broke (5xx). Any other 4xx
// (400, 401, 403, 413) says this message will never be accepted.
func (e *SendError) Transient() bool {
	return e.Status == 0 || e.Status == http.StatusRequestTimeout || e.Status == http.StatusTooEarly || e.Status == http.StatusTooManyRequests || e.Status >= 500
}

// RetryPlan says whether a failed send is worth repeating, and how long the push
// service asked to wait. An error that is not a SendError (a refused endpoint, a
// broken key, a payload that is too large) is permanent.
func RetryPlan(err error) (after time.Duration, retry bool) {
	var send *SendError
	if !errors.As(err, &send) || !send.Transient() {
		return 0, false
	}
	return send.RetryAfter, true
}

// parseRetryAfter reads the header as seconds or as an HTTP date.
func parseRetryAfter(value string, now time.Time) time.Duration {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0
	}
	if seconds, err := strconv.ParseInt(value, 10, 64); err == nil {
		return max(time.Duration(seconds), 0) * time.Second
	}
	if at, err := http.ParseTime(value); err == nil {
		return max(at.Sub(now), 0)
	}
	return 0
}
