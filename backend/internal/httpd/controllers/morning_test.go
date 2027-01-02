package controllers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	morningsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/morning"
)

type fakeMorningSvc struct{ changed int }

func (f *fakeMorningSvc) Settings(context.Context) (morningsvc.Settings, error) {
	return morningsvc.Settings{Time: "08:00", Level: domain.MorningEveryOtherDay}, nil
}
func (f *fakeMorningSvc) Update(context.Context, *string, *int) (morningsvc.Settings, error) {
	f.changed++
	return morningsvc.Settings{Time: "08:00"}, nil
}

func morningRouter(c *MorningController) http.Handler {
	r := chi.NewRouter()
	r.Route("/api/v1", c.Register)
	return r
}

func TestMorningSettingsNeedTheUserClientGate(t *testing.T) {
	svc := &fakeMorningSvc{}
	refuse := func(http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "no", http.StatusForbidden) })
	}
	for name, ctl := range map[string]*MorningController{
		"no gate":       {Svc: svc},
		"refusing gate": {Svc: svc, UserClientGate: refuse},
	} {
		for _, req := range []*http.Request{
			httptest.NewRequest(http.MethodGet, "/api/v1/assistant/morning", nil),
			httptest.NewRequest(http.MethodPatch, "/api/v1/assistant/morning", strings.NewReader(`{"level":"stopped"}`)),
		} {
			rec := httptest.NewRecorder()
			morningRouter(ctl).ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Errorf("%s: %s %s = %d, want 403", name, req.Method, req.URL.Path, rec.Code)
			}
		}
	}
	if svc.changed != 0 {
		t.Fatal("a refused request must change nothing")
	}
}

func TestMorningSettingsPassTheGateAndSpeakInPlainLevels(t *testing.T) {
	svc := &fakeMorningSvc{}
	ctl := &MorningController{Svc: svc, UserClientGate: func(n http.Handler) http.Handler { return n }}
	rec := httptest.NewRecorder()
	morningRouter(ctl).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/assistant/morning", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"every_other_day"`) {
		t.Fatalf("GET = %d %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	morningRouter(ctl).ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/assistant/morning", strings.NewReader(`{"level":"sometimes"}`)))
	if rec.Code != http.StatusBadRequest || svc.changed != 0 {
		t.Fatalf("an unknown level is refused and changes nothing: %d", rec.Code)
	}
}
