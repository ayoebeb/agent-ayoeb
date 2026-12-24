package controllers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/localshare"
)

type fakeShare struct {
	port int
	res  localshare.Result
	err  error
}

func (f *fakeShare) Share(_ context.Context, port int) (localshare.Result, error) {
	f.port = port
	return f.res, f.err
}

func phoneLinkCall(t *testing.T, svc LocalShareService, lan bool, contentType, body string) *httptest.ResponseRecorder {
	t.Helper()
	r := chi.NewRouter()
	(&PhoneLinksController{Svc: svc}).Register(r)
	req := httptest.NewRequest(http.MethodPost, "/phone-links/share", strings.NewReader(body))
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if lan {
		req = req.WithContext(requestscope.WithLAN(req.Context()))
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

func TestPhoneLinkShareReturnsTheTailnetAddress(t *testing.T) {
	svc := &fakeShare{res: localshare.Result{Port: 3000, HTTPSPort: 23000, Origin: "https://pc.ts.net:23000"}}
	rec := phoneLinkCall(t, svc, true, "application/json; charset=utf-8", `{"port":3000}`)
	if rec.Code != http.StatusOK || svc.port != 3000 {
		t.Fatalf("%d %s port %d", rec.Code, rec.Body, svc.port)
	}
	var out PhoneLinkShareResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out != (PhoneLinkShareResponse{Port: 3000, HTTPSPort: 23000, Origin: "https://pc.ts.net:23000"}) {
		t.Fatalf("body %s", rec.Body)
	}
}

func TestPhoneLinkShareMapsEveryRefusal(t *testing.T) {
	cases := []struct {
		err    error
		status int
		code   string
	}{
		{localshare.ErrInvalidPort, 400, "INVALID_PORT"},
		{localshare.ErrPortRefused, 403, "PORT_REFUSED"},
		{fmt.Errorf("%w: connection refused", localshare.ErrNothingRunning), 409, "NOTHING_RUNNING"},
		{fmt.Errorf("%w: not running", localshare.ErrTailscaleUnavailable), 503, "TAILSCALE_UNAVAILABLE"},
		{localshare.ErrNoFreePort, 503, "TAILSCALE_UNAVAILABLE"},
		{errors.New("boom"), 500, "SHARE_FAILED"},
	}
	for _, c := range cases {
		rec := phoneLinkCall(t, &fakeShare{err: c.err}, true, "application/json", `{"port":3000}`)
		if rec.Code != c.status || !strings.Contains(rec.Body.String(), c.code) {
			t.Errorf("%v: %d %s, want %d %s", c.err, rec.Code, rec.Body, c.status, c.code)
		}
	}
}

func TestPhoneLinkShareOnlyForThePairedPhone(t *testing.T) {
	svc := &fakeShare{}
	// Not the LAN listener: a page open on the PC must not be able to share a port.
	if rec := phoneLinkCall(t, svc, false, "application/json", `{"port":3000}`); rec.Code != http.StatusForbidden {
		t.Errorf("loopback: %d", rec.Code)
	}
	// A plain form post could come from any web page.
	if rec := phoneLinkCall(t, svc, true, "text/plain", `{"port":3000}`); rec.Code != http.StatusUnsupportedMediaType {
		t.Errorf("text/plain: %d", rec.Code)
	}
	if rec := phoneLinkCall(t, svc, true, "", `{"port":3000}`); rec.Code != http.StatusUnsupportedMediaType {
		t.Errorf("no content type: %d", rec.Code)
	}
	for _, body := range []string{`{`, `{"port":3000,"host":"example.com"}`, `{"port":"3000"}`} {
		if rec := phoneLinkCall(t, svc, true, "application/json", body); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", body, rec.Code)
		}
	}
	if svc.port != 0 {
		t.Errorf("service called with %d for a refused request", svc.port)
	}
}

func TestPhoneLinkShareWithoutServiceIsNotImplemented(t *testing.T) {
	if rec := phoneLinkCall(t, nil, true, "application/json", `{"port":3000}`); rec.Code != http.StatusNotImplemented {
		t.Errorf("%d", rec.Code)
	}
}
