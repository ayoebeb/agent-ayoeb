package controllers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/push/webpush"
)

type fakeWebPush struct {
	in      webpush.Input
	subErr  error
	testOut webpush.Outcome
	testErr error
	removed bool
	// viewed is what SetViewing was last called with.
	viewed     []string
	subscribed bool
}

func TestWebPushViewingPassesTheOpenCardOn(t *testing.T) {
	svc := &fakeWebPush{subscribed: true}
	h := webPushRouter(svc, allowAll)
	rec := doWebPush(h, http.MethodPost, "/api/v1/webpush/viewing", `{"endpoint":"https://web.push.apple.com/x","kind":"item","projectId":"p1","id":"card"}`)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"subscribed":true`) {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if strings.Join(svc.viewed, "|") != "https://web.push.apple.com/x|item|p1|card" {
		t.Fatalf("viewed %v", svc.viewed)
	}
	// A phone that lost its subscription is told, so it can subscribe again.
	svc.subscribed = false
	if rec := doWebPush(h, http.MethodPost, "/api/v1/webpush/viewing", `{"endpoint":"x"}`); !strings.Contains(rec.Body.String(), `"subscribed":false`) {
		t.Fatalf("%s", rec.Body)
	}
	if rec := doWebPush(webPushRouter(nil, allowAll), http.MethodPost, "/api/v1/webpush/viewing", `{}`); rec.Code != http.StatusNotImplemented {
		t.Fatalf("without a service: %d", rec.Code)
	}
}

func (f *fakeWebPush) SetViewing(endpoint, kind string, project domain.ProjectID, id string) bool {
	f.viewed = []string{endpoint, kind, string(project), id}
	return f.subscribed
}

func (f *fakeWebPush) PublicKey() string { return "PUBLIC" }
func (f *fakeWebPush) Subscribe(in webpush.Input) (webpush.Subscription, error) {
	f.in = in
	if f.subErr != nil {
		return webpush.Subscription{}, f.subErr
	}
	return webpush.Subscription{
		ID: "abc", Endpoint: in.Endpoint, P256dh: in.P256dh, Auth: in.Auth,
		Timezone: in.Timezone, QuietFrom: in.QuietFrom, QuietTo: in.QuietTo,
	}, nil
}
func (f *fakeWebPush) Unsubscribe(string) (bool, error) { return f.removed, nil }
func (f *fakeWebPush) SendTest(context.Context, string) (webpush.Outcome, error) {
	return f.testOut, f.testErr
}

func webPushRouter(svc WebPushService, gate func(http.Handler) http.Handler) http.Handler {
	r := chi.NewRouter()
	r.Route("/api/v1", func(r chi.Router) { (&WebPushController{Svc: svc, UserClientGate: gate}).Register(r) })
	return r
}

func allowAll(next http.Handler) http.Handler { return next }

func doWebPush(h http.Handler, method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

const subscribeBody = `{"endpoint":"https://web.push.apple.com/SECRET-ENDPOINT","keys":{"p256dh":"SECRET-P256","auth":"SECRET-AUTH"},` +
	`"appUrl":"https://pc.example/m/","timezone":"Europe/Amsterdam","quietFrom":"23:00","quietTo":"07:30"}`

func TestWebPushRoutesAreForAPersonsClientOnly(t *testing.T) {
	deny := func(http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusForbidden) })
	}
	for _, gate := range []func(http.Handler) http.Handler{deny, nil} {
		h := webPushRouter(&fakeWebPush{}, gate)
		for method, path := range map[string]string{http.MethodGet: "/api/v1/webpush/config", http.MethodPost: "/api/v1/webpush/subscription"} {
			if rec := doWebPush(h, method, path, subscribeBody); rec.Code != http.StatusForbidden {
				t.Errorf("%s %s = %d", method, path, rec.Code)
			}
		}
	}
}

func TestWebPushConfigReturnsOnlyThePublicKey(t *testing.T) {
	rec := doWebPush(webPushRouter(&fakeWebPush{}, allowAll), http.MethodGet, "/api/v1/webpush/config", "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"publicKey":"PUBLIC"`) || !strings.Contains(rec.Body.String(), `"available":true`) {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	off := doWebPush(webPushRouter(nil, allowAll), http.MethodGet, "/api/v1/webpush/config", "")
	if off.Code != 200 || !strings.Contains(off.Body.String(), `"available":false`) {
		t.Fatalf("without a service: %d %s", off.Code, off.Body)
	}
}

func TestWebPushSubscribeNeverEchoesEndpointOrKeys(t *testing.T) {
	svc := &fakeWebPush{}
	rec := doWebPush(webPushRouter(svc, allowAll), http.MethodPost, "/api/v1/webpush/subscription", subscribeBody)
	if rec.Code != 200 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if svc.in.Endpoint == "" || svc.in.P256dh != "SECRET-P256" || svc.in.Auth != "SECRET-AUTH" || svc.in.QuietFrom != "23:00" || svc.in.AppURL != "https://pc.example/m/" {
		t.Fatalf("the service got %+v", svc.in)
	}
	for _, secret := range []string{"SECRET-ENDPOINT", "SECRET-P256", "SECRET-AUTH", "web.push.apple.com"} {
		if strings.Contains(rec.Body.String(), secret) {
			t.Fatalf("the response contains %q: %s", secret, rec.Body)
		}
	}
}

func TestWebPushSubscribeRefusalsAreFixedSentences(t *testing.T) {
	cases := map[string]struct {
		err  error
		code string
	}{
		"address of an unknown service": {webpush.ErrEndpointNotAllowed, "WEBPUSH_ENDPOINT_NOT_ALLOWED"},
		"anything else":                 {context.DeadlineExceeded, "WEBPUSH_INVALID_SUBSCRIPTION"},
	}
	for name, c := range cases {
		rec := doWebPush(webPushRouter(&fakeWebPush{subErr: c.err}, allowAll), http.MethodPost, "/api/v1/webpush/subscription", subscribeBody)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), c.code) {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body)
		}
		if strings.Contains(rec.Body.String(), "SECRET") || strings.Contains(rec.Body.String(), "deadline") {
			t.Errorf("%s: leaked %s", name, rec.Body)
		}
	}
	rec := doWebPush(webPushRouter(&fakeWebPush{}, allowAll), http.MethodPost, "/api/v1/webpush/subscription", "{")
	if rec.Code != http.StatusBadRequest {
		t.Errorf("bad JSON: %d", rec.Code)
	}
	huge := `{"endpoint":"` + strings.Repeat("a", 20<<10) + `"}`
	if rec := doWebPush(webPushRouter(&fakeWebPush{}, allowAll), http.MethodPost, "/api/v1/webpush/subscription", huge); rec.Code != http.StatusBadRequest {
		t.Errorf("a body over the limit: %d", rec.Code)
	}
}

func TestWebPushRemoveAndTest(t *testing.T) {
	h := webPushRouter(&fakeWebPush{removed: true, testOut: webpush.Delivered}, allowAll)
	if rec := doWebPush(h, http.MethodPost, "/api/v1/webpush/subscription/remove", `{"endpoint":"https://web.push.apple.com/x"}`); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"removed":true`) {
		t.Fatalf("remove: %d %s", rec.Code, rec.Body)
	}
	if rec := doWebPush(h, http.MethodPost, "/api/v1/webpush/test", `{"endpoint":"https://web.push.apple.com/x"}`); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"outcome":"delivered"`) {
		t.Fatalf("test: %d %s", rec.Code, rec.Body)
	}
	gone := webPushRouter(&fakeWebPush{testOut: webpush.Gone}, allowAll)
	if rec := doWebPush(gone, http.MethodPost, "/api/v1/webpush/test", `{"endpoint":"x"}`); !strings.Contains(rec.Body.String(), `"outcome":"gone"`) {
		t.Fatalf("gone: %s", rec.Body)
	}
	unknown := webPushRouter(&fakeWebPush{testErr: webpush.ErrUnknownSubscription}, allowAll)
	if rec := doWebPush(unknown, http.MethodPost, "/api/v1/webpush/test", `{"endpoint":"x"}`); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown: %d", rec.Code)
	}
	for _, path := range []string{"/api/v1/webpush/subscription", "/api/v1/webpush/subscription/remove", "/api/v1/webpush/test"} {
		if rec := doWebPush(webPushRouter(nil, allowAll), http.MethodPost, path, "{}"); rec.Code != http.StatusNotImplemented {
			t.Errorf("%s without a service: %d", path, rec.Code)
		}
	}
}
