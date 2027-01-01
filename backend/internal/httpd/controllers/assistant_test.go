package controllers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	assistantsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/assistant"
)

type fakeAssistantSvc struct {
	readPath string
	updates  []assistantsvc.UpdateInput
	cards    []assistantsvc.CardInput
	caller   domain.SessionID
}

func (f *fakeAssistantSvc) Overview(context.Context) (assistantsvc.Overview, error) {
	return assistantsvc.Overview{Settings: domain.AssistantSettings{Model: "claude-sonnet-5-5", DailyRunCap: 12}}, nil
}
func (f *fakeAssistantSvc) Update(ctx context.Context, in assistantsvc.UpdateInput) (assistantsvc.Overview, error) {
	f.updates = append(f.updates, in)
	return f.Overview(ctx)
}
func (f *fakeAssistantSvc) CorrectNote(context.Context, string, string) error { return nil }
func (f *fakeAssistantSvc) ForgetNote(context.Context, string) error          { return nil }
func (f *fakeAssistantSvc) Forget(context.Context) error                      { return nil }
func (f *fakeAssistantSvc) Context(_ context.Context, caller domain.SessionID) (assistantsvc.Snapshot, error) {
	f.caller = caller
	return assistantsvc.Snapshot{}, nil
}
func (f *fakeAssistantSvc) SetCard(_ context.Context, caller domain.SessionID, in assistantsvc.CardInput) (domain.StandItem, error) {
	f.caller = caller
	f.cards = append(f.cards, in)
	return domain.StandItem{ID: in.ID, Title: in.Title}, nil
}
func (f *fakeAssistantSvc) RemoveCard(context.Context, domain.SessionID, string) (bool, error) {
	return true, nil
}
func (f *fakeAssistantSvc) Remember(context.Context, domain.SessionID, string, string) (domain.AssistantNote, error) {
	return domain.AssistantNote{ID: "n"}, nil
}

func assistantRouter(c *AssistantController) http.Handler {
	r := chi.NewRouter()
	r.Route("/api/v1", c.Register)
	return r
}

func TestAssistantSettingsNeedTheUserClientGate(t *testing.T) {
	svc := &fakeAssistantSvc{}
	refuse := func(http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "no", http.StatusForbidden) })
	}
	for name, ctl := range map[string]*AssistantController{
		"no gate at all":      {Svc: svc},
		"a gate that refuses": {Svc: svc, UserClientGate: refuse},
	} {
		for _, req := range []*http.Request{
			httptest.NewRequest(http.MethodGet, "/api/v1/assistant", nil),
			httptest.NewRequest(http.MethodPut, "/api/v1/assistant", strings.NewReader(`{"enabled":true}`)),
			httptest.NewRequest(http.MethodDelete, "/api/v1/assistant/notes", nil),
			httptest.NewRequest(http.MethodDelete, "/api/v1/assistant/notes/n1", nil),
		} {
			rec := httptest.NewRecorder()
			assistantRouter(ctl).ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Errorf("%s: %s %s = %d, want 403", name, req.Method, req.URL.Path, rec.Code)
			}
		}
	}
	if len(svc.updates) != 0 {
		t.Fatal("a refused request must not change the settings")
	}
}

func TestAssistantSettingsPassTheGateAndCardsUseTheSessionInThePath(t *testing.T) {
	svc := &fakeAssistantSvc{}
	allow := func(next http.Handler) http.Handler { return next }
	ctl := &AssistantController{Svc: svc, UserClientGate: allow}
	rec := httptest.NewRecorder()
	assistantRouter(ctl).ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/assistant", strings.NewReader(`{"enabled":true,"dailyRunCap":5}`)))
	if rec.Code != http.StatusOK || len(svc.updates) != 1 || svc.updates[0].Enabled == nil || !*svc.updates[0].Enabled ||
		svc.updates[0].DailyRunCap == nil || *svc.updates[0].DailyRunCap != 5 {
		t.Fatalf("update = %d %+v", rec.Code, svc.updates)
	}
	rec = httptest.NewRecorder()
	body := `{"title":"Nakijken?","handoffProject":"shop","handoffTask":"Kijk na."}`
	assistantRouter(ctl).ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/assistant-sessions/chat-1/cards/bestel", strings.NewReader(body)))
	if rec.Code != http.StatusOK || svc.caller != "chat-1" || len(svc.cards) != 1 ||
		svc.cards[0].ID != "bestel" || svc.cards[0].HandoffProject != "shop" || svc.cards[0].HandoffTask != "Kijk na." {
		t.Fatalf("set card = %d caller=%q %+v", rec.Code, svc.caller, svc.cards)
	}
	rec = httptest.NewRecorder()
	assistantRouter(&AssistantController{Svc: svc}).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/assistant-sessions/chat-2/context", nil))
	if rec.Code != http.StatusOK || svc.caller != "chat-2" {
		t.Fatalf("the assistant's own routes work without the owner's gate: %d %q", rec.Code, svc.caller)
	}
}

func (f *fakeAssistantSvc) Read(_ context.Context, caller domain.SessionID, path string) (string, error) {
	f.caller = caller
	f.readPath = path
	return "tekst", nil
}

func TestAssistantReadUsesTheSessionInThePathAndNotTheGate(t *testing.T) {
	svc := &fakeAssistantSvc{}
	rec := httptest.NewRecorder()
	assistantRouter(&AssistantController{Svc: svc}).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/assistant-sessions/chat-3/read?path=notes.txt", nil))
	if rec.Code != http.StatusOK || svc.caller != "chat-3" || svc.readPath != "notes.txt" || !strings.Contains(rec.Body.String(), "tekst") {
		t.Fatalf("read = %d caller=%q path=%q body=%s", rec.Code, svc.caller, svc.readPath, rec.Body.String())
	}
}
