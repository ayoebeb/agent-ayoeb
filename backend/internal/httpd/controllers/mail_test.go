package controllers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	mailsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/mail"
)

type fakeMailSvc struct {
	saved  [][2]string
	sender []bool
	wiped  int
	gone   []string
	signed int
}

func (f *fakeMailSvc) State(context.Context) (mailsvc.State, error) {
	return mailsvc.State{SecureStorage: true, ClientConfigured: true, ClientHint: "12345678…", NotifySender: true,
		Accounts: []mailsvc.AccountView{{ID: "a1", Email: "me@example.org", Status: domain.MailAccountOK}}}, nil
}
func (f *fakeMailSvc) CheckClient(id, _ string) []mailsvc.Problem {
	if id == "" {
		return []mailsvc.Problem{{Field: "client_id", Text: "Vul het client-ID in."}}
	}
	return nil
}
func (f *fakeMailSvc) SaveClient(_ context.Context, id, secret string) error {
	f.saved = append(f.saved, [2]string{id, secret})
	return nil
}
func (f *fakeMailSvc) SetNotifySender(_ context.Context, on bool) error {
	f.sender = append(f.sender, on)
	return nil
}
func (f *fakeMailSvc) SetUnderstandMail(context.Context, bool) error { return nil }
func (f *fakeMailSvc) Understood(context.Context) ([]mailsvc.UnderstoodView, error) {
	return []mailsvc.UnderstoodView{{Sender: "Karin", Category: "ask", Text: "Karin vraagt iets van je", Summary: "Karin wil de offerte."}}, nil
}
func (f *fakeMailSvc) BeginSignIn(context.Context) (mailsvc.SignInStart, error) {
	f.signed++
	return mailsvc.SignInStart{ID: "s1", URL: "https://accounts.example.org/auth"}, nil
}
func (f *fakeMailSvc) SignInStatus(id string) (mailsvc.SignInState, bool) {
	return mailsvc.SignInState{ID: id, State: "done", Email: "me@example.org"}, id == "s1"
}
func (f *fakeMailSvc) RemoveAccount(_ context.Context, id string) error {
	f.gone = append(f.gone, id)
	return nil
}
func (f *fakeMailSvc) Wipe(context.Context) error { f.wiped++; return nil }

func mailRouter(c *MailController) http.Handler {
	r := chi.NewRouter()
	r.Route("/api/v1", c.Register)
	return r
}

func TestMailSettingsNeedTheUserClientGate(t *testing.T) {
	svc := &fakeMailSvc{}
	refuse := func(http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "no", http.StatusForbidden) })
	}
	for name, ctl := range map[string]*MailController{"no gate": {Svc: svc}, "refusing gate": {Svc: svc, UserClientGate: refuse}} {
		for _, req := range []*http.Request{
			httptest.NewRequest(http.MethodGet, "/api/v1/mail", nil),
			httptest.NewRequest(http.MethodGet, "/api/v1/mail/understood", nil),
			httptest.NewRequest(http.MethodPatch, "/api/v1/mail", strings.NewReader(`{"notifySender":false}`)),
			httptest.NewRequest(http.MethodDelete, "/api/v1/mail", nil),
			httptest.NewRequest(http.MethodPost, "/api/v1/mail/client/check", strings.NewReader(`{"clientId":"x"}`)),
			httptest.NewRequest(http.MethodPut, "/api/v1/mail/client", strings.NewReader(`{"clientId":"x","clientSecret":"y"}`)),
			httptest.NewRequest(http.MethodPost, "/api/v1/mail/sign-in", nil),
			httptest.NewRequest(http.MethodGet, "/api/v1/mail/sign-in/s1", nil),
			httptest.NewRequest(http.MethodDelete, "/api/v1/mail/accounts/a1", nil),
		} {
			rec := httptest.NewRecorder()
			mailRouter(ctl).ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Errorf("%s: %s %s = %d, want 403", name, req.Method, req.URL.Path, rec.Code)
			}
		}
	}
	if len(svc.saved)+len(svc.sender)+svc.wiped+len(svc.gone)+svc.signed != 0 {
		t.Fatal("a refused request must change nothing")
	}
}

func TestMailSettingsPassTheGateAndNeverShowASecret(t *testing.T) {
	svc := &fakeMailSvc{}
	ctl := &MailController{Svc: svc, UserClientGate: func(n http.Handler) http.Handler { return n }}
	do := func(method, path, body string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		mailRouter(ctl).ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)))
		return rec
	}
	rec := do(http.MethodGet, "/api/v1/mail", "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"clientHint":"12345678…"`) || strings.Contains(strings.ToLower(rec.Body.String()), "secret") {
		t.Fatalf("get = %d %s", rec.Code, rec.Body)
	}
	if rec = do(http.MethodPost, "/api/v1/mail/client/check", `{"clientId":""}`); !strings.Contains(rec.Body.String(), "Vul het client-ID in.") {
		t.Fatalf("check = %d %s", rec.Code, rec.Body)
	}
	if rec = do(http.MethodPost, "/api/v1/mail/client/check", `{"clientId":"ok"}`); !strings.Contains(rec.Body.String(), `"problems":[]`) {
		t.Fatalf("no problems must be an empty list: %s", rec.Body)
	}
	if rec = do(http.MethodGet, "/api/v1/mail/understood", ""); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"summary":"Karin wil de offerte."`) || !strings.Contains(rec.Body.String(), `"text":"Karin vraagt iets van je"`) {
		t.Fatalf("understood = %d %s", rec.Code, rec.Body)
	}
	do(http.MethodPut, "/api/v1/mail/client", `{"clientId":"id","clientSecret":"s"}`)
	do(http.MethodPatch, "/api/v1/mail", `{"notifySender":false}`)
	do(http.MethodDelete, "/api/v1/mail/accounts/a1", "")
	do(http.MethodDelete, "/api/v1/mail", "")
	if len(svc.saved) != 1 || len(svc.sender) != 1 || svc.sender[0] || len(svc.gone) != 1 || svc.wiped != 1 {
		t.Fatalf("service calls: %+v", svc)
	}
	if rec = do(http.MethodPost, "/api/v1/mail/sign-in", ""); !strings.Contains(rec.Body.String(), `"id":"s1"`) {
		t.Fatalf("sign-in = %d %s", rec.Code, rec.Body)
	}
	if rec = do(http.MethodGet, "/api/v1/mail/sign-in/nope", ""); rec.Code != http.StatusNotFound {
		t.Fatalf("an unknown sign-in is 404, got %d", rec.Code)
	}
}

func TestMailRoutesWithoutAServiceSayNotAvailable(t *testing.T) {
	ctl := &MailController{UserClientGate: func(n http.Handler) http.Handler { return n }}
	rec := httptest.NewRecorder()
	mailRouter(ctl).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/mail", nil))
	if rec.Code != http.StatusNotImplemented {
		t.Fatalf("got %d", rec.Code)
	}
}
