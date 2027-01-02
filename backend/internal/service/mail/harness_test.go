package mail

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// fakeMessage is one mail in the fake mailbox.
type fakeMessage struct {
	ID, ThreadID string
	Labels       []string
	From         string
	Subject      string
	At           time.Time
	// Headers are extra headers, such as Auto-Submitted.
	Headers map[string]string
	// Snippet is Gmail's own first lines of the mail.
	Snippet string
}

// fakeGoogle stands in for Google's token address and one Gmail mailbox per token.
// It records every request so a test can prove nothing but reads was sent.
type fakeGoogle struct {
	t   *testing.T
	srv *httptest.Server
	mu  sync.Mutex

	clientID, clientSecret string
	// grantedScope is what the fake says it granted at sign-in.
	grantedScope string
	// refreshError makes the refresh answer with this Google error ("invalid_grant").
	refreshError string
	// tokenDown makes the token address fail.
	tokenDown bool
	// email is the mailbox behind the next sign-in.
	email     string
	messages  []fakeMessage
	historyID int
	// added lists, per history id after which it happened, the mails added.
	history    []fakeChange
	historyOld bool
	// historyPage, when above zero, is how many changes one answer holds.
	historyPage int
	// apiOff makes Gmail answer that the API is off in the project.
	apiOff bool
	// unauthorizedOnce makes the next Gmail call answer 401, as an expired token does.
	unauthorizedOnce bool
	tick             int
	revoked          []string
	requests         []string
	bodyReads        int
}

type fakeChange struct {
	ID int
	Ms []string // message ids added
}

func newFakeGoogle(t *testing.T) *fakeGoogle {
	f := &fakeGoogle{t: t, clientID: "1234567890-abcdefgh.apps.googleusercontent.com", clientSecret: "GOCSPX-abcdefghijklmnopqrstuvwx",
		grantedScope: Scope, email: "owner@example.org", historyID: 100}
	f.srv = httptest.NewServer(http.HandlerFunc(f.handle))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeGoogle) endpoints() Endpoints {
	return Endpoints{Auth: f.srv.URL + "/auth", Token: f.srv.URL + "/token", Revoke: f.srv.URL + "/revoke", Gmail: f.srv.URL + "/gmail/v1/users/me"}
}

func (f *fakeGoogle) add(m fakeMessage) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if m.ThreadID == "" {
		m.ThreadID = m.ID
	}
	if m.At.IsZero() {
		// Every mail is a second later than the one before, so "after" is never a tie.
		f.tick++
		m.At = time.Date(2027, 1, 5, 8, 0, 0, 0, time.UTC).Add(time.Duration(f.tick) * time.Second)
	}
	f.messages = append(f.messages, m)
	f.historyID++
	f.history = append(f.history, fakeChange{ID: f.historyID, Ms: []string{m.ID}})
}

func (f *fakeGoogle) find(id string) (fakeMessage, bool) {
	for _, m := range f.messages {
		if m.ID == id {
			return m, true
		}
	}
	return fakeMessage{}, false
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (f *fakeGoogle) handle(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requests = append(f.requests, r.Method+" "+r.URL.Path)
	switch {
	case r.URL.Path == "/token" && r.Method == http.MethodPost:
		_ = r.ParseForm()
		if f.tokenDown {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "backend_error"})
			return
		}
		if r.Form.Get("client_id") != f.clientID || r.Form.Get("client_secret") != f.clientSecret {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid_client"})
			return
		}
		switch r.Form.Get("grant_type") {
		case "authorization_code":
			if r.Form.Get("code") != "good-code" {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_grant"})
				return
			}
			if r.Form.Get("code_verifier") == "" {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_request"})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"access_token": "access-1", "refresh_token": "refresh-secret-1", "expires_in": 3600, "scope": f.grantedScope})
		case "refresh_token":
			if f.refreshError != "" {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": f.refreshError})
				return
			}
			if r.Form.Get("refresh_token") != "refresh-secret-1" {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_grant"})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"access_token": "access-2", "expires_in": 3600})
		}
	case r.URL.Path == "/revoke" && r.Method == http.MethodPost:
		_ = r.ParseForm()
		f.revoked = append(f.revoked, r.Form.Get("token"))
		writeJSON(w, http.StatusOK, map[string]string{})
	case strings.HasPrefix(r.URL.Path, "/gmail/v1/users/me/"):
		if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer access-") {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		if f.apiOff {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": map[string]any{"code": 403, "errors": []map[string]string{{"reason": "accessNotConfigured"}}}})
			return
		}
		if f.unauthorizedOnce {
			f.unauthorizedOnce = false
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "expired"})
			return
		}
		f.gmail(w, r, strings.TrimPrefix(r.URL.Path, "/gmail/v1/users/me"))
	default:
		http.NotFound(w, r)
	}
}

func (f *fakeGoogle) gmail(w http.ResponseWriter, r *http.Request, path string) {
	switch {
	case path == "/profile":
		writeJSON(w, http.StatusOK, map[string]string{"emailAddress": f.email, "historyId": strconv.Itoa(f.historyID)})
	case path == "/history":
		if f.historyOld {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": map[string]any{"code": 404}})
			return
		}
		start, _ := strconv.Atoi(r.URL.Query().Get("startHistoryId"))
		var records []map[string]any
		skip, _ := strconv.Atoi(r.URL.Query().Get("pageToken"))
		next := ""
		seen := 0
		for _, c := range f.history {
			if c.ID <= start {
				continue
			}
			seen++
			if seen <= skip {
				continue
			}
			if f.historyPage > 0 && len(records) == f.historyPage {
				next = strconv.Itoa(seen - 1)
				break
			}
			var added []map[string]any
			for _, id := range c.Ms {
				m, _ := f.find(id)
				added = append(added, map[string]any{"message": map[string]any{"id": m.ID, "threadId": m.ThreadID, "labelIds": m.Labels}})
			}
			records = append(records, map[string]any{"id": strconv.Itoa(c.ID), "messagesAdded": added})
		}
		out := map[string]any{"history": records, "historyId": strconv.Itoa(f.historyID)}
		if next != "" {
			out["nextPageToken"] = next
		}
		writeJSON(w, http.StatusOK, out)
	case path == "/messages":
		q := r.URL.Query()
		want := q["labelIds"]
		var out []map[string]string
		for i := len(f.messages) - 1; i >= 0; i-- {
			m := f.messages[i]
			if len(want) > 0 && !has(m.Labels, want[0]) {
				continue
			}
			if strings.Contains(q.Get("q"), "in:inbox") && has(m.Labels, labelSent) {
				continue
			}
			out = append(out, map[string]string{"id": m.ID, "threadId": m.ThreadID})
		}
		writeJSON(w, http.StatusOK, map[string]any{"messages": out})
	case strings.HasPrefix(path, "/messages/"):
		if r.URL.Query().Get("format") == "full" || r.URL.Query().Get("format") == "raw" || r.URL.Query().Get("format") == "" {
			f.bodyReads++
		}
		m, ok := f.find(strings.TrimPrefix(path, "/messages/"))
		if !ok {
			writeJSON(w, http.StatusNotFound, map[string]any{})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"id": m.ID, "threadId": m.ThreadID, "labelIds": m.Labels,
			"internalDate": strconv.FormatInt(m.At.UnixMilli(), 10), "snippet": m.Snippet,
			"payload": map[string]any{"headers": headersOf(m)}})
	default:
		http.NotFound(w, r)
	}
}

func headersOf(m fakeMessage) []map[string]string {
	out := []map[string]string{{"name": "From", "value": m.From}, {"name": "Subject", "value": m.Subject}}
	for k, v := range m.Headers {
		out = append(out, map[string]string{"name": k, "value": v})
	}
	return out
}

// ---- in-memory store ----

type memStore struct {
	mu       sync.Mutex
	settings domain.MailSettings
	// settingsErr makes reading the settings fail, like a busy database.
	settingsErr error
	accounts    map[string]domain.MailAccount
	threads     map[string]time.Time
	seen        map[string]bool
	notified    map[string]time.Time
	kept        map[string]domain.MailKept
	answers     []domain.MailAnswer
	understood  map[string]domain.MailUnderstood
}

func newMemStore() *memStore {
	return &memStore{settings: domain.MailSettings{NotifySender: true}, accounts: map[string]domain.MailAccount{}, threads: map[string]time.Time{},
		seen: map[string]bool{}, notified: map[string]time.Time{}, kept: map[string]domain.MailKept{}}
}

func (m *memStore) GetMailSettings(context.Context) (domain.MailSettings, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.settingsErr != nil {
		return domain.MailSettings{}, m.settingsErr
	}
	return m.settings, nil
}
func (m *memStore) SaveMailSettings(_ context.Context, s domain.MailSettings) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.settings = s
	return nil
}
func (m *memStore) ListMailAccounts(context.Context) ([]domain.MailAccount, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []domain.MailAccount
	for _, a := range m.accounts {
		out = append(out, a)
	}
	for i := range out { // stable order for tests
		for j := i + 1; j < len(out); j++ {
			if out[j].ID < out[i].ID {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out, nil
}
func (m *memStore) GetMailAccount(_ context.Context, id string) (domain.MailAccount, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	a, ok := m.accounts[id]
	return a, ok, nil
}
func (m *memStore) SaveMailAccount(_ context.Context, a domain.MailAccount) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if old, ok := m.accounts[a.ID]; ok {
		old.Email, old.RefreshSealed, old.Status, old.StatusNote = a.Email, a.RefreshSealed, domain.MailAccountOK, ""
		m.accounts[a.ID] = old
		return nil
	}
	a.Status = domain.MailAccountOK
	m.accounts[a.ID] = a
	return nil
}
func (m *memStore) SetMailAccountState(_ context.Context, id, history string, status domain.MailAccountStatus, note string, at time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	a := m.accounts[id]
	a.HistoryID, a.Status, a.StatusNote, a.CheckedAt = history, status, note, at
	m.accounts[id] = a
	return nil
}
func (m *memStore) DeleteMailAccount(_ context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.accounts, id)
	for k := range m.threads {
		if strings.HasPrefix(k, id+"|") {
			delete(m.threads, k)
		}
	}
	for k := range m.seen {
		if strings.HasPrefix(k, id+"|") {
			delete(m.seen, k)
		}
	}
	for k := range m.kept {
		if strings.HasPrefix(k, id+"|") {
			delete(m.kept, k)
		}
	}
	return nil
}
func (m *memStore) WipeMail(context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.settings = domain.MailSettings{NotifySender: true}
	m.answers, m.understood = nil, nil
	m.accounts, m.threads, m.seen, m.notified, m.kept = map[string]domain.MailAccount{}, map[string]time.Time{}, map[string]bool{}, map[string]time.Time{}, map[string]domain.MailKept{}
	return nil
}
func (m *memStore) AddMailSent(_ context.Context, account string, sent []domain.MailSent, _ time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, t := range sent {
		k := account + "|" + t.ThreadID
		if at, ok := m.threads[k]; !ok || t.At.After(at) {
			m.threads[k] = t.At
		}
	}
	return nil
}
func (m *memStore) MailThreadSent(_ context.Context, account, thread string) (time.Time, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	at, ok := m.threads[account+"|"+thread]
	return at, ok, nil
}
func (m *memStore) ClaimMailMessage(_ context.Context, account, message string, notified bool, at time.Time) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	k := account + "|" + message
	if m.seen[k] {
		return false, nil
	}
	m.seen[k] = true
	if notified {
		m.notified[k] = at
	}
	return true, nil
}
func (m *memStore) MailNoticesSince(_ context.Context, since time.Time) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, at := range m.notified {
		if !at.Before(since) {
			n++
		}
	}
	return n, nil
}
func (m *memStore) AddMailKept(_ context.Context, k domain.MailKept) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.kept[k.AccountID+"|"+k.MessageID] = k
	return nil
}
func (m *memStore) ListMailKept(_ context.Context, since time.Time) ([]domain.MailKept, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []domain.MailKept
	for _, k := range m.kept {
		if !k.ReceivedAt.Before(since) {
			out = append(out, k)
		}
	}
	return out, nil
}
func (m *memStore) AddMailAnswer(_ context.Context, a domain.MailAnswer) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, have := range m.answers {
		if have.AccountID == a.AccountID && have.MessageID == a.MessageID {
			return nil
		}
	}
	m.answers = append(m.answers, a)
	return nil
}
func (m *memStore) ListMailAnswers(context.Context) ([]domain.MailAnswer, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]domain.MailAnswer(nil), m.answers...), nil
}
func (m *memStore) DeleteMailAnswers(_ context.Context, account, thread string, upTo time.Time) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var keep []domain.MailAnswer
	n := 0
	for _, a := range m.answers {
		if a.AccountID == account && a.ThreadID == thread && !a.At.After(upTo) {
			n++
			continue
		}
		keep = append(keep, a)
	}
	m.answers = keep
	return n, nil
}
func (m *memStore) ClearMailAnswers(context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.answers = nil
	return nil
}
func (m *memStore) PruneMail(context.Context, time.Time, time.Time) error { return nil }
func (m *memStore) AddMailUnderstood(_ context.Context, u domain.MailUnderstood) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.understood == nil {
		m.understood = map[string]domain.MailUnderstood{}
	}
	if _, ok := m.understood[u.AccountID+"|"+u.MessageID]; !ok {
		m.understood[u.AccountID+"|"+u.MessageID] = u
	}
	return nil
}
func (m *memStore) PendingMailUnderstood(_ context.Context, limit int) ([]domain.MailUnderstood, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []domain.MailUnderstood
	for _, u := range m.understood {
		if u.Category == "" {
			out = append(out, u)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].MessageID < out[j].MessageID })
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}
func (m *memStore) ListMailUnderstood(_ context.Context, since time.Time) ([]domain.MailUnderstood, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []domain.MailUnderstood
	for _, u := range m.understood {
		if u.Category != "" && !u.ReceivedAt.Before(since) {
			out = append(out, u)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].MessageID < out[j].MessageID })
	return out, nil
}
func (m *memStore) SaveMailUnderstood(_ context.Context, account, message string, c domain.MailCategory, summary string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	k := account + "|" + message
	u := m.understood[k]
	u.Category, u.Summary, u.Snippet = c, summary, ""
	m.understood[k] = u
	return nil
}
func (m *memStore) DropStaleMailUnderstood(_ context.Context, before, doneBefore time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for k, u := range m.understood {
		if (u.Category == "" && u.ReceivedAt.Before(before)) || (u.Category != "" && u.ReceivedAt.Before(doneBefore)) {
			delete(m.understood, k)
		}
	}
	return nil
}
func (m *memStore) ClearMailUnderstood(context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.understood = nil
	return nil
}

// ---- recorders ----

type notices struct {
	mu   sync.Mutex
	list []string
	keys []string
	// noPhone makes the notice report that no phone could be told.
	noPhone bool
}

func (n *notices) Reply(_ context.Context, key, text string, report func(bool)) {
	n.mu.Lock()
	n.keys = append(n.keys, key)
	n.list = append(n.list, text)
	phone := !n.noPhone
	n.mu.Unlock()
	report(phone)
}

type cards struct {
	mu      sync.Mutex
	put     map[string]string
	puts    int
	removed []string
	erased  []string
}

func (c *cards) Put(_ context.Context, id, title, detail string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.put == nil {
		c.put = map[string]string{}
	}
	c.put[id] = title + "\n" + detail
	c.puts++
}
func (c *cards) Open(_ context.Context, id string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.put[id]
	return ok
}
func (c *cards) Erase(ctx context.Context, id string) {
	c.Remove(ctx, id)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.erased = append(c.erased, id)
}
func (c *cards) Remove(_ context.Context, id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.removed = append(c.removed, id)
	delete(c.put, id)
}

// rig is a service wired to the fakes.
type rig struct {
	svc   *Service
	g     *fakeGoogle
	store *memStore
	n     *notices
	c     *cards
	now   time.Time
}

func newRig(t *testing.T) *rig {
	t.Helper()
	g := newFakeGoogle(t)
	r := &rig{g: g, store: newMemStore(), n: &notices{}, c: &cards{}, now: time.Date(2027, 1, 5, 9, 0, 0, 0, time.Local)}
	r.svc = New(Deps{Store: r.store, Vault: fakeVault{}, Endpoints: g.endpoints(), Notifier: r.n, Cards: r.c, Clock: func() time.Time { return r.now }, PollEvery: time.Minute})
	r.svc.spawn = func(f func()) { f() }
	return r
}

// signedIn saves the client and signs a mailbox in through the real loopback flow.
func (r *rig) signedIn(t *testing.T) domain.MailAccount {
	t.Helper()
	ctx := context.Background()
	if err := r.svc.SaveClient(ctx, r.g.clientID, r.g.clientSecret); err != nil {
		t.Fatalf("save client: %v", err)
	}
	start, err := r.svc.BeginSignIn(ctx)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	u, _ := url.Parse(start.URL)
	cb := u.Query().Get("redirect_uri") + "?state=" + url.QueryEscape(u.Query().Get("state")) + "&code=good-code"
	resp, err := http.Get(cb)
	if err != nil {
		t.Fatalf("callback: %v", err)
	}
	_ = resp.Body.Close()
	st, _ := r.svc.SignInStatus(start.ID)
	if st.State != "done" {
		t.Fatalf("sign-in state = %+v", st)
	}
	accounts, _ := r.store.ListMailAccounts(ctx)
	for _, a := range accounts {
		if strings.EqualFold(a.Email, r.g.email) {
			return a
		}
	}
	t.Fatal("account not stored")
	return domain.MailAccount{}
}

func (r *rig) poll() { r.svc.PollAll(context.Background()) }

func parseURL(t *testing.T, raw string) *url.URL {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func redirectOf(t *testing.T, authURL string) string {
	return parseURL(t, authURL).Query().Get("redirect_uri")
}

func httpGet(t *testing.T, u string) int {
	t.Helper()
	resp, err := http.Get(u)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	return resp.StatusCode
}
