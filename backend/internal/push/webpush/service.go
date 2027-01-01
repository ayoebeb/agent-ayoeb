package webpush

import (
	"context"
	"crypto/sha256"
	"errors"
	"log/slog"
	"net/http"
	"time"
)

// Options configures Open. Every field is optional.
type Options struct {
	// Subject is the VAPID contact; see Config.Subject.
	Subject string
	// Policy, HTTPClient and Now are for tests; production uses the defaults.
	Policy     Policy
	HTTPClient *http.Client
	Now        func() time.Time
	Log        *slog.Logger
}

// Service is the general sending side: keys, subscriptions and one way to
// deliver a Notice to a phone. What decides that a notice is sent (the Stand,
// reminders, mail) lives elsewhere and calls Deliver.
type Service struct {
	keys   *Keys
	store  *Store
	sender *Sender
}

// Open loads (or creates) the VAPID keys and the subscriptions under dataDir.
func Open(dataDir string, o Options) (*Service, error) {
	keys, err := LoadOrCreateKeys(KeysPath(dataDir))
	if err != nil {
		return nil, err
	}
	store, err := OpenStore(SubscriptionsPath(dataDir), o.Policy)
	if err != nil {
		return nil, err
	}
	if o.Now != nil {
		store.now = o.Now
	}
	sender := NewSender(Config{Keys: keys, Store: store, Policy: o.Policy, Subject: o.Subject, HTTPClient: o.HTTPClient, Now: o.Now, Log: o.Log})
	return &Service{keys: keys, store: store, sender: sender}, nil
}

// PublicKey is the only key material an API may return.
func (s *Service) PublicKey() string { return s.keys.PublicKey() }

// Subscribe stores or updates a phone's subscription.
func (s *Service) Subscribe(in Input) (Subscription, error) { return s.store.Upsert(in) }

// Unsubscribe removes the subscription of an endpoint.
func (s *Service) Unsubscribe(endpoint string) (bool, error) { return s.store.Remove(endpoint) }

// Lookup returns the subscription of an endpoint.
func (s *Service) Lookup(endpoint string) (Subscription, bool) { return s.store.Get(endpoint) }

// Subscriptions lists every subscription.
func (s *Service) Subscriptions() []Subscription { return s.store.List() }

// MarkSettled records that everything waiting for a subscription, up to at, was
// sent or dropped on purpose.
func (s *Service) MarkSettled(id string, at time.Time) error { return s.store.MarkSettled(id, at) }

// ErrUnknownSubscription is returned for an endpoint that has no subscription.
var ErrUnknownSubscription = errors.New("webpush: unknown subscription")

// SendTest sends the test notice of the phone's "Stuur een proefmelding" button.
// A test message is a real message: it is sent at once, through the same path,
// whatever the quiet hours say, because the owner just asked for it.
func (s *Service) SendTest(ctx context.Context, endpoint string) (Outcome, error) {
	sub, ok := s.store.Get(endpoint)
	if !ok {
		return Failed, ErrUnknownSubscription
	}
	return s.Deliver(ctx, sub, Notice{Title: "Ayo", Body: "Dit is een proefmelding. Meldingen van Ayo werken.", Tag: "test"})
}

// Deliver sends one notice to one subscription. A subscription the push
// service reports as gone is removed.
func (s *Service) Deliver(ctx context.Context, sub Subscription, n Notice) (Outcome, error) {
	msg := Message{Plain: n.Payload(sub.AppURL), TTL: 12 * time.Hour, Urgency: UrgencyHigh}
	if n.Tag != "" {
		// A topic lets a newer message replace an older one the push service still holds.
		sum := sha256.Sum256([]byte(n.Tag))
		msg.Topic = b64.EncodeToString(sum[:18])[:24]
	}
	return s.sender.Send(ctx, sub, msg)
}
