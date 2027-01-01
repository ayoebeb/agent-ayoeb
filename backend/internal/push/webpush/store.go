package webpush

import (
	"crypto/ecdh"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	_ "time/tzdata" // the phone's time zone is looked up by name, with no operating-system database needed
)

// SubscriptionsPath is where subscriptions are kept under the data dir.
func SubscriptionsPath(dataDir string) string {
	return filepath.Join(dataDir, "mobile", "webpush-subscriptions.json")
}

// maxSubscriptions bounds the file: one owner has a handful of devices, and
// the oldest is dropped past this.
const maxSubscriptions = 10

// Default quiet hours of a new subscription.
const (
	DefaultQuietFrom = "23:00"
	DefaultQuietTo   = "07:30"
)

var clockRE = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)

// Subscription is one browser the owner allowed to receive messages, with how
// and when it wants them. The endpoint and keys are secrets of the push
// channel: they are stored here and used to send, and never leave the daemon.
type Subscription struct {
	ID       string `json:"id"`
	Endpoint string `json:"endpoint"`
	P256dh   string `json:"p256dh"`
	Auth     string `json:"auth"`
	// AppURL is the address of the phone app (https, ending in /m/), which a
	// notification opens.
	AppURL string `json:"appUrl"`
	// Timezone is the phone's IANA zone: quiet hours are in its local time.
	Timezone string `json:"timezone"`
	// QuietFrom and QuietTo are "HH:MM"; both empty means no quiet hours. The
	// range may cross midnight.
	QuietFrom string    `json:"quietFrom"`
	QuietTo   string    `json:"quietTo"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
	// SettledAt is the last time everything that waited for this phone was dealt
	// with: sent, or dropped because it was answered or on screen. After a restart,
	// only what is newer than this is announced again.
	SettledAt time.Time `json:"settledAt,omitzero"`
}

// Location is the phone's time zone, or UTC when it is unknown.
func (s Subscription) Location() *time.Location {
	if loc, err := time.LoadLocation(s.Timezone); err == nil && s.Timezone != "" {
		return loc
	}
	return time.UTC
}

// Input is what a phone sends to subscribe or to change its settings.
type Input struct {
	Endpoint  string
	P256dh    string
	Auth      string
	AppURL    string
	Timezone  string
	QuietFrom string
	QuietTo   string
}

// Store is the subscription file, held in memory.
type Store struct {
	path   string
	policy Policy
	now    func() time.Time

	mu   sync.RWMutex
	subs map[string]Subscription // by ID
}

// OpenStore reads the subscriptions at path. A missing file is an empty store.
func OpenStore(path string, policy Policy) (*Store, error) {
	if policy == nil {
		policy = KnownServices
	}
	s := &Store{path: path, policy: policy, now: time.Now, subs: map[string]Subscription{}}
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return s, nil
	}
	if err != nil {
		return nil, fmt.Errorf("webpush: read subscriptions: %w", err)
	}
	var file struct {
		Subscriptions []Subscription `json:"subscriptions"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		return nil, errors.New("webpush: the subscription file cannot be read")
	}
	for _, sub := range file.Subscriptions {
		// A file edited by hand must not bring back an address we would refuse now.
		if s.policy.Allowed(sub.Endpoint) == nil && sub.ID != "" {
			s.subs[sub.ID] = sub
		}
	}
	return s, nil
}

// idOf names a subscription without revealing its endpoint.
func idOf(endpoint string) string {
	sum := sha256.Sum256([]byte(endpoint))
	return hex.EncodeToString(sum[:8])
}

// Upsert validates and stores a subscription. The same endpoint updates its row.
func (s *Store) Upsert(in Input) (Subscription, error) {
	if err := s.policy.Allowed(in.Endpoint); err != nil {
		return Subscription{}, err
	}
	if len(in.Endpoint) > 2048 {
		return Subscription{}, ErrEndpointNotAllowed
	}
	p, err := b64.DecodeString(in.P256dh)
	if err != nil {
		return Subscription{}, errors.New("webpush: bad subscription key")
	}
	if _, err := ecdh.P256().NewPublicKey(p); err != nil {
		return Subscription{}, errors.New("webpush: bad subscription key")
	}
	a, err := b64.DecodeString(in.Auth)
	if err != nil || len(a) != authSecretSize {
		return Subscription{}, errors.New("webpush: bad subscription secret")
	}
	appURL, err := cleanAppURL(in.AppURL)
	if err != nil {
		return Subscription{}, err
	}
	if _, err := time.LoadLocation(in.Timezone); err != nil || in.Timezone == "" || in.Timezone == "Local" {
		return Subscription{}, errors.New("webpush: unknown time zone")
	}
	if (in.QuietFrom == "") != (in.QuietTo == "") ||
		(in.QuietFrom != "" && (!clockRE.MatchString(in.QuietFrom) || !clockRE.MatchString(in.QuietTo))) {
		return Subscription{}, errors.New("webpush: bad quiet hours")
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now().UTC()
	id := idOf(in.Endpoint)
	sub := Subscription{
		ID: id, Endpoint: in.Endpoint, P256dh: in.P256dh, Auth: in.Auth, AppURL: appURL,
		Timezone: in.Timezone, QuietFrom: in.QuietFrom, QuietTo: in.QuietTo, CreatedAt: now, UpdatedAt: now,
	}
	if old, ok := s.subs[id]; ok {
		sub.CreatedAt = old.CreatedAt
		sub.SettledAt = old.SettledAt
	}
	s.subs[id] = sub
	s.trimLocked()
	if err := s.saveLocked(); err != nil {
		return Subscription{}, err
	}
	return sub, nil
}

// cleanAppURL accepts the phone app's own https address, ending in /m/. It is
// only written into a notification for the phone to open, never fetched.
func cleanAppURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || len(raw) > 512 {
		return "", errors.New("webpush: bad app address")
	}
	if !strings.HasSuffix(u.Path, "/m/") {
		return "", errors.New("webpush: bad app address")
	}
	return u.String(), nil
}

func (s *Store) trimLocked() {
	if len(s.subs) <= maxSubscriptions {
		return
	}
	all := s.listLocked()
	sort.Slice(all, func(i, j int) bool { return all[i].UpdatedAt.Before(all[j].UpdatedAt) })
	for _, sub := range all[:len(all)-maxSubscriptions] {
		delete(s.subs, sub.ID)
	}
}

// Remove deletes the subscription of an endpoint and reports whether it existed.
func (s *Store) Remove(endpoint string) (bool, error) { return s.removeID(idOf(endpoint)) }

func (s *Store) removeID(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.subs[id]; !ok {
		return false, nil
	}
	delete(s.subs, id)
	return true, s.saveLocked()
}

// MarkSettled records that everything waiting for a subscription, up to at, was
// dealt with. It only moves forward, and does nothing for an unknown id.
func (s *Store) MarkSettled(id string, at time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	sub, ok := s.subs[id]
	if !ok || !at.After(sub.SettledAt) {
		return nil
	}
	sub.SettledAt = at.UTC()
	s.subs[id] = sub
	return s.saveLocked()
}

// Get returns the subscription of an endpoint.
func (s *Store) Get(endpoint string) (Subscription, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	sub, ok := s.subs[idOf(endpoint)]
	return sub, ok
}

// List returns every subscription, oldest first.
func (s *Store) List() []Subscription {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.listLocked()
}

func (s *Store) listLocked() []Subscription {
	out := make([]Subscription, 0, len(s.subs))
	for _, sub := range s.subs {
		out = append(out, sub)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].ID < out[j].ID
		}
		return out[i].CreatedAt.Before(out[j].CreatedAt)
	})
	return out
}

func (s *Store) saveLocked() error {
	out, err := json.Marshal(struct {
		Subscriptions []Subscription `json:"subscriptions"`
	}{s.listLocked()})
	if err != nil {
		return err
	}
	if err := writeFileAtomic(s.path, out); err != nil {
		return errors.New("webpush: the subscription file cannot be saved")
	}
	return nil
}
