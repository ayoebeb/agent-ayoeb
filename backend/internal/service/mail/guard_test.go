package mail

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"testing"
)

func TestTheClientCanOnlyRead(t *testing.T) {
	g := newFakeGoogle(t)
	ep := g.endpoints()
	hc := newHTTPClient(nil, ep)
	do := func(method, u string) error {
		req, _ := http.NewRequestWithContext(context.Background(), method, u, strings.NewReader("x"))
		resp, err := hc.Do(req)
		if err == nil {
			_ = resp.Body.Close()
		}
		return err
	}
	readOnly := func(err error) bool { return errors.Is(err, ErrReadOnly) }

	// Every way of changing a mailbox is refused before it leaves the machine.
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete} {
		for _, path := range []string{"/messages/send", "/messages/abc/modify", "/messages/abc/trash", "/drafts", "/messages/abc", "/labels", "/settings/filters", "/history"} {
			if err := do(method, ep.Gmail+path); !readOnly(err) {
				t.Errorf("%s %s was not refused: %v", method, path, err)
			}
		}
	}
	// Reads that are not needed are refused too: bodies, attachments, drafts, settings.
	for _, u := range []string{
		ep.Gmail + "/messages/abc?format=full",
		ep.Gmail + "/messages/abc?format=raw",
		ep.Gmail + "/messages/abc?format=metadata&format=full",
		ep.Gmail + "/messages/abc?format=full&format=metadata",
		ep.Gmail + "/messages/abc",
		ep.Gmail + "/messages/abc/attachments/a1?format=metadata",
		ep.Gmail + "/drafts",
		ep.Gmail + "/settings/forwardingAddresses",
		ep.Gmail + "/labels",
		ep.Gmail + "/threads/t1?format=full",
	} {
		if err := do(http.MethodGet, u); !readOnly(err) {
			t.Errorf("GET %s was not refused: %v", u, err)
		}
	}
	// Other hosts are refused, also a look-alike of the mailbox address.
	for _, u := range []string{"https://example.org/gmail/v1/users/me/profile", "http://127.0.0.1:1/gmail/v1/users/me/profile", "https://gmail.googleapis.com.example.org/gmail/v1/users/me/profile"} {
		if err := do(http.MethodGet, u); !readOnly(err) {
			t.Errorf("GET %s was not refused: %v", u, err)
		}
	}
	// Posting to the token address is allowed (keeping the sign-in alive), posting elsewhere on that host is not.
	if err := do(http.MethodPost, ep.Token); readOnly(err) {
		t.Error("the token address must be reachable")
	}
	if err := do(http.MethodPost, g.srv.URL+"/other"); !readOnly(err) {
		t.Error("another path on the token host must be refused")
	}
	if err := do(http.MethodGet, ep.Token); !readOnly(err) {
		t.Error("a GET of the token address must be refused")
	}
	// The permitted reads pass.
	for _, u := range []string{ep.Gmail + "/profile", ep.Gmail + "/history?startHistoryId=1", ep.Gmail + "/messages?maxResults=5", ep.Gmail + "/messages/abc?format=metadata"} {
		if err := do(http.MethodGet, u); readOnly(err) {
			t.Errorf("GET %s was refused", u)
		}
	}
	// Nothing that was refused reached the server.
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, rq := range g.requests {
		if strings.HasPrefix(rq, "DELETE") || strings.HasPrefix(rq, "PUT") || strings.HasPrefix(rq, "PATCH") || strings.Contains(rq, "/send") || strings.Contains(rq, "/drafts") {
			t.Errorf("a write reached Google: %s", rq)
		}
	}
	if g.bodyReads != 0 {
		t.Errorf("%d mail bodies were requested", g.bodyReads)
	}
}

// readerMethods lists the exported methods of Reader by name.
func readerMethods() []string {
	t := reflect.TypeOf(&Reader{})
	out := make([]string, 0, t.NumMethod())
	for i := 0; i < t.NumMethod(); i++ {
		out = append(out, t.Method(i).Name)
	}
	return out
}

func TestTheReaderHasNoWayToWrite(t *testing.T) {
	// The Reader's whole surface is reads. The list is explicit, so a new method
	// has to be added here on purpose.
	want := map[string]bool{"Profile": true, "History": true, "Find": true, "Message": true}
	got := map[string]bool{}
	for _, name := range readerMethods() {
		got[name] = true
	}
	for name := range got {
		if !want[name] {
			t.Errorf("Reader has a method %q that is not on the list of reads", name)
		}
	}
}

func TestOnlyTheReadScopeIsAskedFor(t *testing.T) {
	if Scope != "https://www.googleapis.com/auth/gmail.readonly" {
		t.Fatalf("scope = %q", Scope)
	}
	r := newRig(t)
	raw := r.svc.authURL(r.g.clientID, "http://127.0.0.1:1/callback", "s", "c")
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	if got := u.Query().Get("scope"); got != Scope {
		t.Fatalf("the sign-in asks for %q", got)
	}
	if u.Query().Get("code_challenge_method") != "S256" || u.Query().Get("access_type") != "offline" {
		t.Fatalf("sign-in must use PKCE and offline access: %s", raw)
	}
}

func TestMoreThanReadingGrantedIsRefusedAndTakenBack(t *testing.T) {
	for name, scope := range map[string]string{
		"full mail access":      "https://mail.google.com/",
		"read plus send":        Scope + " https://www.googleapis.com/auth/gmail.send",
		"read plus modify":      Scope + " https://www.googleapis.com/auth/gmail.modify",
		"nothing readable":      "openid email",
		"empty":                 "",
		"read plus other scope": Scope + " https://www.googleapis.com/auth/drive",
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			r.g.grantedScope = scope
			ctx := context.Background()
			if err := r.svc.SaveClient(ctx, r.g.clientID, r.g.clientSecret); err != nil {
				t.Fatal(err)
			}
			start, err := r.svc.BeginSignIn(ctx)
			if err != nil {
				t.Fatal(err)
			}
			u, _ := url.Parse(start.URL)
			resp, err := http.Get(u.Query().Get("redirect_uri") + "?state=" + url.QueryEscape(u.Query().Get("state")) + "&code=good-code")
			if err != nil {
				t.Fatal(err)
			}
			_ = resp.Body.Close()
			if st, _ := r.svc.SignInStatus(start.ID); st.State != "failed" || !strings.Contains(st.Message, "alleen lezen") && scope != "" && scope != "openid email" {
				t.Fatalf("state = %+v", st)
			}
			if accounts, _ := r.store.ListMailAccounts(ctx); len(accounts) != 0 {
				t.Fatal("nothing may be stored")
			}
			r.g.mu.Lock()
			defer r.g.mu.Unlock()
			if scope != "" && len(r.g.revoked) != 1 {
				t.Fatalf("the permission must be taken back, revoked = %v", r.g.revoked)
			}
		})
	}
}

func TestGrantedOnlyReadAcceptsTheReadScopeWithIdentity(t *testing.T) {
	if !grantedOnlyRead(Scope) || !grantedOnlyRead("openid email "+Scope) {
		t.Fatal("the read scope, with identity scopes, is fine")
	}
	if grantedOnlyRead("https://mail.google.com/") || grantedOnlyRead("") {
		t.Fatal("anything else is not")
	}
}
