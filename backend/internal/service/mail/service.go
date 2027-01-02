package mail

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// Store is what the mail reader keeps. *sqlite/store.Store satisfies it.
type Store interface {
	GetMailSettings(ctx context.Context) (domain.MailSettings, error)
	SaveMailSettings(ctx context.Context, s domain.MailSettings) error
	ListMailAccounts(ctx context.Context) ([]domain.MailAccount, error)
	GetMailAccount(ctx context.Context, id string) (domain.MailAccount, bool, error)
	SaveMailAccount(ctx context.Context, a domain.MailAccount) error
	SetMailAccountState(ctx context.Context, id, historyID string, status domain.MailAccountStatus, note string, at time.Time) error
	DeleteMailAccount(ctx context.Context, id string) error
	WipeMail(ctx context.Context) error
	AddMailSent(ctx context.Context, account string, sent []domain.MailSent, at time.Time) error
	MailThreadSent(ctx context.Context, account, thread string) (time.Time, bool, error)
	AddMailAnswer(ctx context.Context, a domain.MailAnswer) error
	ListMailAnswers(ctx context.Context) ([]domain.MailAnswer, error)
	DeleteMailAnswers(ctx context.Context, account, thread string, upTo time.Time) (int, error)
	ClearMailAnswers(ctx context.Context) error
	ClaimMailMessage(ctx context.Context, account, message string, notified bool, at time.Time) (bool, error)
	MailNoticesSince(ctx context.Context, since time.Time) (int, error)
	AddMailKept(ctx context.Context, k domain.MailKept) error
	ListMailKept(ctx context.Context, since time.Time) ([]domain.MailKept, error)
	PruneMail(ctx context.Context, before, threadsBefore time.Time) error
	AddMailUnderstood(ctx context.Context, u domain.MailUnderstood) error
	PendingMailUnderstood(ctx context.Context, limit int) ([]domain.MailUnderstood, error)
	ListMailUnderstood(ctx context.Context, since time.Time) ([]domain.MailUnderstood, error)
	SaveMailUnderstood(ctx context.Context, account, message string, category domain.MailCategory, summary string) error
	DropStaleMailUnderstood(ctx context.Context, pendingBefore, doneBefore time.Time) error
	ClearMailUnderstood(ctx context.Context) error
}

// Notifier gives the one calm notice. It follows the existing quiet hours and
// bundling; nothing here decides when it is shown.
type Notifier interface {
	// Reply offers the notice. report is called once: true when a phone got it,
	// false when none can (not set up, off, or the delivery failed for good).
	Reply(ctx context.Context, key, text string, report func(delivered bool))
}

// Cards puts and removes a plain card for the owner (a sign-in that died). It
// needs no assistant and no chat.
type Cards interface {
	Put(ctx context.Context, id, title, detail string)
	Remove(ctx context.Context, id string)
	// Erase is Remove for a card that holds mail text (sender names): it is also
	// overwritten in the database file.
	Erase(ctx context.Context, id string)
	// Open says whether a card with this id is still on the Stand.
	Open(ctx context.Context, id string) bool
}

// Deps configures a Service.
type Deps struct {
	Store     Store
	Vault     Vault
	Endpoints Endpoints
	// Transport is the network under the read-only client; nil means the default.
	Transport http.RoundTripper
	Notifier  Notifier
	Cards     Cards
	// Runner and Gate let the assistant understand mail (both nil: never).
	Runner Runner
	Gate   RunGate
	Clock  func() time.Time
	Log    *slog.Logger
	// PollEvery is how often the mailboxes are read; zero means two minutes.
	PollEvery time.Duration
}

// Limits that keep the reader calm.
const (
	defaultPollEvery   = 2 * time.Minute
	maxHistoryPages    = 5
	maxMessagesPerPoll = 100
	maxSentThreads     = 100
	maxSentMails       = 200
	threadKeepDays     = 90
	sentLookback       = "newer_than:30d"
	resyncLookback     = "in:inbox newer_than:2d"
	maxResyncNotices   = 3
	// maxNoticesPerDay is a safety net, not a quota: replies beyond it are still
	// counted as seen, and the owner sees them in their mail.
	maxNoticesPerDay = 10
	keepDays         = 14
)

// Service reads the owner's mail, read-only.
type Service struct {
	store     Store
	vault     Vault
	ep        Endpoints
	hc        *http.Client
	notifier  Notifier
	cards     Cards
	now       func() time.Time
	log       *slog.Logger
	pollEvery time.Duration

	runner Runner
	gate   RunGate
	// spawn starts background work; tests run it inline.
	spawn func(func())

	understandMu      sync.Mutex // one understanding run at a time
	lastUnderstand    time.Time
	understandBackoff time.Time
	settingsMu        sync.Mutex // switch changes read and write the settings row
	cardMu            sync.Mutex // one card operation at a time (the answers card)
	mu                sync.Mutex
	tokens            map[string]cachedToken
	failing           map[string]failure
	signIn            *signInRun
}

type cachedToken struct {
	value   string
	expires time.Time
}

type failure struct {
	count int
	until time.Time
	// apiOff is set once the card about a switched-off Gmail API was put.
	apiOff bool
}

// New builds the service.
func New(d Deps) *Service {
	if d.Clock == nil {
		d.Clock = time.Now
	}
	if d.Log == nil {
		d.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if d.Endpoints.Gmail == "" {
		d.Endpoints = GoogleEndpoints
	}
	if d.PollEvery <= 0 {
		d.PollEvery = defaultPollEvery
	}
	return &Service{
		store: d.Store, vault: d.Vault, ep: d.Endpoints, hc: newHTTPClient(d.Transport, d.Endpoints),
		notifier: d.Notifier, cards: d.Cards, runner: d.Runner, gate: d.Gate, spawn: func(f func()) { go f() }, now: d.Clock, log: d.Log, pollEvery: d.PollEvery,
		tokens: map[string]cachedToken{}, failing: map[string]failure{},
	}
}

func accountID(email string) string {
	sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(email))))
	return hex.EncodeToString(sum[:8])
}

func randomString(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// ---- state for the settings page ----

// AccountView is a connected mailbox as the owner sees it.
type AccountView struct {
	ID        string
	Email     string
	Status    domain.MailAccountStatus
	Note      string
	CheckedAt time.Time
}

// State is what the mail settings page shows. It holds no secret.
type State struct {
	// SecureStorage is false when this system cannot keep the sign-in safely.
	SecureStorage    bool
	ClientConfigured bool
	// ClientHint is the start of the client id, enough to recognise it.
	ClientHint   string
	NotifySender bool
	// UnderstandMail is the owner's switch for letting the assistant understand mail.
	UnderstandMail bool
	// UnderstandAvailable is false when this app cannot run the chat without tools
	// (the assistant does not run on Claude here); the switch then does nothing.
	UnderstandAvailable bool
	Accounts            []AccountView
	KeptCount           int
}

// State reads the page's state.
func (s *Service) State(ctx context.Context) (State, error) {
	settings, err := s.store.GetMailSettings(ctx)
	if err != nil {
		return State{}, err
	}
	accounts, err := s.store.ListMailAccounts(ctx)
	if err != nil {
		return State{}, err
	}
	kept, err := s.store.ListMailKept(ctx, s.now().AddDate(0, 0, -keepDays))
	if err != nil {
		return State{}, err
	}
	_, sealErr := s.vault.Seal([]byte("probe"))
	st := State{
		SecureStorage: sealErr == nil, ClientConfigured: settings.ClientID != "" && len(settings.ClientSecretSealed) > 0,
		NotifySender: settings.NotifySender, UnderstandMail: settings.UnderstandMail, UnderstandAvailable: s.runner != nil && s.gate != nil, KeptCount: len(kept),
	}
	if st.ClientConfigured {
		st.ClientHint = settings.ClientID[:min(len(settings.ClientID), 8)] + "…"
	}
	for _, a := range accounts {
		st.Accounts = append(st.Accounts, AccountView{ID: a.ID, Email: a.Email, Status: a.Status, Note: a.StatusNote, CheckedAt: a.CheckedAt})
	}
	return st, nil
}

// Connected says whether at least one mailbox is linked. The morning card uses it
// to know whether it may show a mail part at all.
func (s *Service) Connected(ctx context.Context) bool {
	accounts, err := s.store.ListMailAccounts(ctx)
	return err == nil && len(accounts) > 0
}

// CheckClient checks the look of what was pasted, with no network and nothing saved.
func (s *Service) CheckClient(idField, secretField string) []Problem {
	_, _, problems := CleanClient(idField, secretField)
	return problems
}

// SaveClient stores the client of the owner's own Google project. The values are
// checked for their look and then with Google, so a wrong pair is told now and not
// at the first sign-in. The secret is stored sealed.
func (s *Service) SaveClient(ctx context.Context, idField, secretField string) error {
	id, secret, problems := CleanClient(idField, secretField)
	if len(problems) > 0 {
		return apierr.Invalid("MAIL_CLIENT_INVALID", problems[0].Text, nil)
	}
	if _, err := s.vault.Seal([]byte("probe")); err != nil {
		return apierr.Conflict("MAIL_NO_SECURE_STORAGE", "Op dit systeem kan ik de aanmelding nog niet veilig bewaren, dus ik lees hier geen mail.", nil)
	}
	switch err := s.probeClient(ctx, id, secret); {
	case errors.Is(err, ErrBadClient):
		return apierr.Invalid("MAIL_CLIENT_UNKNOWN", "Google kent deze combinatie van ID en geheim niet. Kopieer ze opnieuw van de pagina 'Clients' van je project.", nil)
	case err != nil:
		return apierr.Conflict("MAIL_GOOGLE_UNREACHABLE", "Ik kan Google nu niet bereiken om het te controleren. Probeer het zo nog eens.", nil)
	}
	sealed, err := s.vault.Seal([]byte(secret))
	if err != nil {
		return apierr.Conflict("MAIL_NO_SECURE_STORAGE", "Op dit systeem kan ik de aanmelding nog niet veilig bewaren, dus ik lees hier geen mail.", nil)
	}
	st, err := s.store.GetMailSettings(ctx)
	if err != nil {
		return err
	}
	st.ClientID, st.ClientSecretSealed, st.UpdatedAt = id, sealed, s.now()
	return s.store.SaveMailSettings(ctx, st)
}

// SetNotifySender turns the sender's name in the notice on or off.
func (s *Service) SetNotifySender(ctx context.Context, on bool) error {
	st, err := s.store.GetMailSettings(ctx)
	if err != nil {
		return err
	}
	st.NotifySender, st.UpdatedAt = on, s.now()
	return s.store.SaveMailSettings(ctx, st)
}

// probeClient asks Google's token address with a code that cannot be valid. The
// answer says whether the client id and secret are known: "invalid_client" means
// they are not, "invalid_grant" means they are (the fake code is what failed).
func (s *Service) probeClient(ctx context.Context, id, secret string) error {
	form := url.Values{"grant_type": {"authorization_code"}, "code": {"probe"}, "redirect_uri": {"http://127.0.0.1"},
		"client_id": {id}, "client_secret": {secret}}
	code, _, err := s.tokenCall(ctx, s.ep.Token, form)
	if err != nil {
		return err
	}
	if code == "invalid_client" {
		return ErrBadClient
	}
	return nil
}

type tokenReply struct {
	Access  string `json:"access_token"`
	Refresh string `json:"refresh_token"`
	Scope   string `json:"scope"`
	Expires int    `json:"expires_in"`
	Err     string `json:"error"`
}

// tokenCall posts to Google's token (or revoke) address. It returns Google's
// error code when it named one. A failure to reach Google is ErrTransient.
func (s *Service) tokenCall(ctx context.Context, endpoint string, form url.Values) (string, tokenReply, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewBufferString(form.Encode()))
	if err != nil {
		return "", tokenReply{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := s.hc.Do(req)
	if err != nil {
		return "", tokenReply{}, fmt.Errorf("%w: %w", ErrTransient, err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var reply tokenReply
	_ = json.Unmarshal(body, &reply)
	if resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests {
		return "", reply, fmt.Errorf("%w: status %d", ErrTransient, resp.StatusCode)
	}
	return reply.Err, reply, nil
}

func (s *Service) clientCreds(ctx context.Context) (id, secret string, err error) {
	st, err := s.store.GetMailSettings(ctx)
	if err != nil {
		return "", "", err
	}
	if st.ClientID == "" || len(st.ClientSecretSealed) == 0 {
		return "", "", apierr.Conflict("MAIL_CLIENT_MISSING", "Vul eerst de gegevens van je eigen Google-project in.", nil)
	}
	plain, err := s.vault.Open(st.ClientSecretSealed)
	if err != nil {
		return "", "", apierr.Conflict("MAIL_NO_SECURE_STORAGE", "Het bewaarde geheim kan ik niet openen. Vul de gegevens van je project opnieuw in.", nil)
	}
	return st.ClientID, string(plain), nil
}

// accessToken returns a valid access token for an account, refreshing when needed.
func (s *Service) accessToken(ctx context.Context, a domain.MailAccount) (string, error) {
	s.mu.Lock()
	if t, ok := s.tokens[a.ID]; ok && s.now().Before(t.expires.Add(-time.Minute)) {
		s.mu.Unlock()
		return t.value, nil
	}
	s.mu.Unlock()
	clientID, secret, err := s.clientCreds(ctx)
	if err != nil {
		// Only a client that is missing or cannot be opened is a client problem.
		// Anything else (a busy database, say) passes and is tried again later.
		var ae *apierr.Error
		if errors.As(err, &ae) {
			return "", ErrBadClient
		}
		return "", fmt.Errorf("%w: %w", ErrTransient, err)
	}
	refresh, err := s.vault.Open(a.RefreshSealed)
	if err != nil {
		return "", ErrNeedsSignIn
	}
	code, reply, err := s.tokenCall(ctx, s.ep.Token, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {string(refresh)},
		"client_id": {clientID}, "client_secret": {secret}})
	if err != nil {
		return "", err
	}
	switch code {
	case "":
	case "invalid_client", "unauthorized_client":
		return "", ErrBadClient
	case "invalid_grant":
		return "", ErrNeedsSignIn
	default:
		return "", fmt.Errorf("%w: %s", ErrTransient, code)
	}
	if reply.Access == "" {
		return "", fmt.Errorf("%w: empty answer", ErrTransient)
	}
	s.mu.Lock()
	s.tokens[a.ID] = cachedToken{value: reply.Access, expires: s.now().Add(time.Duration(reply.Expires) * time.Second)}
	s.mu.Unlock()
	return reply.Access, nil
}

func (s *Service) reader(a domain.MailAccount) *Reader {
	return &Reader{hc: s.hc, base: s.ep.Gmail, token: func(ctx context.Context) (string, error) { return s.accessToken(ctx, a) },
		forget: func() {
			s.mu.Lock()
			delete(s.tokens, a.ID)
			s.mu.Unlock()
		}}
}

// grantedOnlyRead is true when Google granted the read scope and nothing more.
func grantedOnlyRead(scope string) bool {
	fields := strings.Fields(scope)
	if len(fields) == 0 {
		return false
	}
	ok := false
	for _, f := range fields {
		switch f {
		case Scope:
			ok = true
		case "openid", "email", "profile", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile":
		default:
			return false
		}
	}
	return ok
}

// RemoveAccount signs one mailbox out: the sign-in is revoked at Google (best
// effort) and everything kept for it is deleted.
func (s *Service) RemoveAccount(ctx context.Context, id string) error {
	a, ok, err := s.store.GetMailAccount(ctx, id)
	if err != nil {
		return err
	}
	if !ok {
		return apierr.NotFound("MAIL_ACCOUNT_NOT_FOUND", "Dit postvak is niet verbonden")
	}
	s.revoke(ctx, a)
	s.forget(id)
	// The cards name senders and the mailbox, so they are erased from the file and not
	// only removed; the two that may hold other mailboxes' mail are built again without it.
	var hadAnswers, hadUnderstood bool
	if s.cards != nil {
		s.cardMu.Lock()
		hadAnswers, hadUnderstood = s.cards.Open(ctx, answersCardID), s.cards.Open(ctx, understandCardID)
		s.cards.Erase(ctx, signInCardID(id))
		s.cards.Erase(ctx, apiCardID(id))
		s.cards.Erase(ctx, answersCardID)
		s.cards.Erase(ctx, understandCardID)
		s.cardMu.Unlock()
	}
	if err := s.store.DeleteMailAccount(ctx, id); err != nil {
		return err
	}
	if s.cards != nil {
		if hadAnswers {
			s.cardMu.Lock()
			s.putAnswersCard(ctx) // what is left of the other mailboxes
			s.cardMu.Unlock()
		}
		if hadUnderstood {
			s.refreshUnderstoodCard(ctx, true)
		}
	}
	return nil
}

// Wipe is "Mail uit en wissen": every sign-in is revoked and everything mail
// related is deleted, including the client settings.
func (s *Service) Wipe(ctx context.Context) error {
	accounts, err := s.store.ListMailAccounts(ctx)
	if err != nil {
		return err
	}
	for _, a := range accounts {
		s.revoke(ctx, a)
		s.forget(a.ID)
		if s.cards != nil {
			s.cards.Erase(ctx, signInCardID(a.ID))
			s.cards.Erase(ctx, apiCardID(a.ID))
		}
	}
	if s.cards != nil {
		s.cards.Erase(ctx, answersCardID)
		s.cards.Erase(ctx, understandCardID)
		s.cards.Remove(ctx, understandOffCard)
	}
	s.cancelSignIn()
	return s.store.WipeMail(ctx)
}

func (s *Service) forget(id string) {
	s.mu.Lock()
	delete(s.tokens, id)
	delete(s.failing, id)
	s.mu.Unlock()
}

func (s *Service) revoke(ctx context.Context, a domain.MailAccount) {
	refresh, err := s.vault.Open(a.RefreshSealed)
	if err != nil {
		return
	}
	if _, _, err := s.tokenCall(ctx, s.ep.Revoke, url.Values{"token": {string(refresh)}}); err != nil {
		s.log.Warn("mail: could not revoke a sign-in at Google", "err", err)
	}
}

func signInCardID(account string) string { return "mail-signin-" + account }

func apiCardID(account string) string { return "mail-api-" + account }
