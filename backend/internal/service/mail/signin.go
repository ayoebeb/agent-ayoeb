package mail

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"html"
	"net"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

const signInTimeout = 10 * time.Minute

// SignInState is how a sign-in that was started is doing.
type SignInState struct {
	ID string
	// State is "waiting" (the owner is in the browser), "done" or "failed".
	State   string
	Message string
	Email   string
}

// SignInStart is what the page needs to send the owner to Google.
type SignInStart struct {
	ID  string
	URL string
}

type signInRun struct {
	id     string
	cancel context.CancelFunc
	mu     sync.Mutex
	state  SignInState
}

func (r *signInRun) set(state, message, email string) {
	r.mu.Lock()
	r.state = SignInState{ID: r.id, State: state, Message: message, Email: email}
	r.mu.Unlock()
}

func (r *signInRun) get() SignInState {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.state
}

func (s *Service) cancelSignIn() {
	s.mu.Lock()
	run := s.signIn
	s.signIn = nil
	s.mu.Unlock()
	if run != nil {
		run.cancel()
	}
}

// SignInStatus says how the sign-in with this id is doing.
func (s *Service) SignInStatus(id string) (SignInState, bool) {
	s.mu.Lock()
	run := s.signIn
	s.mu.Unlock()
	if run == nil || run.id != id {
		return SignInState{}, false
	}
	return run.get(), true
}

func pkcePair() (verifier, challenge string) {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	verifier = base64.RawURLEncoding.EncodeToString(b)
	sum := sha256.Sum256([]byte(verifier))
	return verifier, base64.RawURLEncoding.EncodeToString(sum[:])
}

// AuthURL is the address the owner opens to sign in. The owner picks the account
// there. Only the read scope is asked for.
func (s *Service) authURL(clientID, redirect, state, challenge string) string {
	q := url.Values{
		"client_id": {clientID}, "redirect_uri": {redirect}, "response_type": {"code"}, "scope": {Scope},
		"access_type": {"offline"}, "prompt": {"select_account consent"}, "state": {state},
		"code_challenge": {challenge}, "code_challenge_method": {"S256"}, "include_granted_scopes": {"false"},
	}
	return s.ep.Auth + "?" + q.Encode()
}

// BeginSignIn starts a sign-in: the daemon listens on a port of this computer
// only, for the one answer Google sends back, and the owner opens the returned
// address in the browser. Starting another sign-in replaces the one that waits.
func (s *Service) BeginSignIn(ctx context.Context) (SignInStart, error) {
	clientID, secret, err := s.clientCreds(ctx)
	if err != nil {
		return SignInStart{}, err
	}
	if _, err := s.vault.Seal([]byte("probe")); err != nil {
		return SignInStart{}, apierr.Conflict("MAIL_NO_SECURE_STORAGE", "Op dit systeem kan ik de aanmelding nog niet veilig bewaren, dus ik lees hier geen mail.", nil)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return SignInStart{}, apierr.Conflict("MAIL_SIGNIN_UNAVAILABLE", "Ik kan het inloggen nu niet starten. Probeer het zo nog eens.", nil)
	}
	s.cancelSignIn()
	runCtx, cancel := context.WithTimeout(context.Background(), signInTimeout)
	run := &signInRun{id: randomString(8), cancel: cancel}
	run.set("waiting", "", "")
	s.mu.Lock()
	s.signIn = run
	s.mu.Unlock()

	state := randomString(16)
	verifier, challenge := pkcePair()
	redirect := fmt.Sprintf("http://%s/callback", ln.Addr().String())
	mux := http.NewServeMux()
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	var once sync.Once
	finish := func() { once.Do(func() { go func() { time.Sleep(time.Second); _ = srv.Close(); cancel() }() }) }
	mux.HandleFunc("/callback", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(state)) != 1 {
			page(w, http.StatusBadRequest, "Dit hoort niet bij jouw inlogpoging.", false)
			return
		}
		if e := q.Get("error"); e != "" {
			msg := "Het inloggen is niet gelukt."
			if e == "access_denied" {
				msg = "Je hebt geen toestemming gegeven, dus ik heb niets verbonden."
			}
			run.set("failed", msg, "")
			page(w, http.StatusOK, msg, false)
			finish()
			return
		}
		email, msg := s.finishSignIn(runCtx, clientID, secret, redirect, verifier, q.Get("code"))
		if msg != "" {
			run.set("failed", msg, "")
			page(w, http.StatusOK, msg, false)
		} else {
			run.set("done", "", email)
			page(w, http.StatusOK, "Gelukt. Je kunt dit venster sluiten en terug naar Ayo gaan.", true)
		}
		finish()
	})
	go func() { _ = srv.Serve(ln) }()
	go func() {
		<-runCtx.Done()
		_ = srv.Close()
		if run.get().State == "waiting" {
			run.set("failed", "Het inloggen duurde te lang. Begin opnieuw.", "")
		}
	}()
	return SignInStart{ID: run.id, URL: s.authURL(clientID, redirect, state, challenge)}, nil
}

// finishSignIn trades Google's one-time code for the sign-in, checks that only
// the read permission was given, and connects the mailbox. It returns the email
// address of the mailbox, or a plain Dutch message when it did not work.
func (s *Service) finishSignIn(ctx context.Context, clientID, secret, redirect, verifier, code string) (string, string) {
	if code == "" {
		return "", "Google gaf geen code terug. Begin opnieuw."
	}
	errCode, reply, err := s.tokenCall(ctx, s.ep.Token, url.Values{"grant_type": {"authorization_code"}, "code": {code}, "redirect_uri": {redirect},
		"client_id": {clientID}, "client_secret": {secret}, "code_verifier": {verifier}})
	switch {
	case err != nil:
		return "", "Ik kan Google nu niet bereiken. Probeer het zo nog eens."
	case errCode == "invalid_client":
		return "", "Google kent de gegevens van je project niet. Controleer het client-ID en het clientgeheim."
	case errCode != "":
		return "", "Google weigerde de aanmelding. Begin opnieuw."
	}
	if !grantedOnlyRead(reply.Scope) {
		// More than reading was granted: keep nothing, and take the permission back.
		if reply.Refresh != "" {
			_, _, _ = s.tokenCall(ctx, s.ep.Revoke, url.Values{"token": {reply.Refresh}})
		}
		return "", "Google gaf meer rechten dan alleen lezen. Daarom heb ik niets verbonden. Log opnieuw in en geef alleen het lezen van je mail toe."
	}
	if reply.Refresh == "" || reply.Access == "" {
		return "", "Google gaf geen blijvende aanmelding. Begin opnieuw, en kies ook 'Toestaan' bij het laatste scherm."
	}
	static := &Reader{hc: s.hc, base: s.ep.Gmail, token: func(context.Context) (string, error) { return reply.Access, nil }}
	profile, err := static.Profile(ctx)
	if err != nil || profile.Email == "" {
		return "", "Ik kon het postvak niet lezen na het inloggen. Begin opnieuw."
	}
	sealed, err := s.vault.Seal([]byte(reply.Refresh))
	if err != nil {
		return "", "Op dit systeem kan ik de aanmelding nog niet veilig bewaren, dus ik lees hier geen mail."
	}
	a := domain.MailAccount{ID: accountID(profile.Email), Email: profile.Email, RefreshSealed: sealed, CreatedAt: s.now()}
	before, known, _ := s.store.GetMailAccount(ctx, a.ID)
	if err := s.store.SaveMailAccount(ctx, a); err != nil {
		return "", "Het bewaren van de aanmelding is mislukt. Begin opnieuw."
	}
	s.mu.Lock()
	s.tokens[a.ID] = cachedToken{value: reply.Access, expires: s.now().Add(time.Duration(reply.Expires) * time.Second)}
	delete(s.failing, a.ID)
	s.mu.Unlock()
	if s.cards != nil {
		s.cards.Remove(ctx, signInCardID(a.ID))
	}
	if known && before.HistoryID != "" {
		// The same mailbox signing in again: carry on where reading stopped, so a reply
		// that came while the sign-in was dead is still announced (a history id that has
		// aged out is handled by the bounded resync).
		if err := s.learnSentThreads(ctx, a, static); err != nil {
			s.log.Warn("mail: reading the sent mail of a returning mailbox failed", "err", err)
		}
		return profile.Email, ""
	}
	// A new mailbox: from here on only what arrives is looked at; nothing old is announced.
	if err := s.baseline(ctx, a, static, profile); err != nil {
		s.log.Warn("mail: first read of a new mailbox failed", "err", err)
	}
	return profile.Email, ""
}

// page answers the browser once the owner is back from Google.
func page(w http.ResponseWriter, status int, text string, ok bool) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	mark := "!"
	if ok {
		mark = "✓"
	}
	_, _ = fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><title>Ayo</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>%s</h1><p>%s</p></body>`,
		mark, html.EscapeString(text))
}
