package controllers_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/staging"
)

type fakeStagingService struct {
	writes []string
}

func (f *fakeStagingService) Sync(_ context.Context, project domain.ProjectID, req staging.SyncRequest) (staging.SyncResult, error) {
	f.writes = append(f.writes, "sync "+string(project)+" "+string(req.Workers[0]))
	return staging.SyncResult{Branch: "ao/staging"}, nil
}

func (f *fakeStagingService) Status(context.Context, domain.ProjectID) (staging.Status, error) {
	return staging.Status{Branch: "ao/staging"}, nil
}

func (f *fakeStagingService) Start(context.Context, domain.ProjectID, string) (previewserver.Status, error) {
	f.writes = append(f.writes, "start")
	return previewserver.Status{State: previewserver.StateReady}, nil
}

func (f *fakeStagingService) Stop(context.Context, domain.ProjectID) (previewserver.Status, error) {
	f.writes = append(f.writes, "stop")
	return previewserver.Status{State: previewserver.StateStopped}, nil
}

type fakeStagingSessions []domain.Session

func (f fakeStagingSessions) List(_ context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error) {
	var out []domain.Session
	for _, sess := range f {
		if sess.ProjectID == filter.ProjectID {
			out = append(out, sess)
		}
	}
	return out, nil
}

// fakeStagingCapabilities accepts an agent token equal to the stored verifier.
type fakeStagingCapabilities struct{}

func (fakeStagingCapabilities) Valid(_ domain.SessionID, token, verifier string) bool {
	return token != "" && token == verifier
}

// fakeStagingShells holds the preview token of the person's shell per session.
type fakeStagingShells map[domain.SessionID]string

func (f fakeStagingShells) ValidPreviewCapability(_ context.Context, id domain.SessionID, token string) (bool, error) {
	return token != "" && f[id] == token, nil
}

func stagingSession(id, project string, kind domain.SessionKind, terminated bool) domain.Session {
	sess := domain.Session{}
	sess.ID, sess.ProjectID, sess.Kind, sess.IsTerminated = domain.SessionID(id), domain.ProjectID(project), kind, terminated
	sess.Metadata.BrowserCapabilityVerifier = "agent-" + id
	return sess
}

func TestStagingWritesNeedAVerifiedOwnerOrOrchestrator(t *testing.T) {
	svc := &fakeStagingService{}
	router := chi.NewRouter()
	router.Use(caller.Middleware)
	(&controllers.StagingController{
		Svc: svc,
		Sessions: fakeStagingSessions{
			stagingSession("p-1", "p", domain.KindOrchestrator, false),
			stagingSession("p-old", "p", domain.KindOrchestrator, true),
			stagingSession("p-2", "p", domain.KindWorker, false),
			stagingSession("q-1", "q", domain.KindOrchestrator, false),
		},
		Capabilities: fakeStagingCapabilities{},
		Shells:       fakeStagingShells{"p-2": "shell-p-2", "q-1": "shell-q-1"},
	}).Register(router)

	call := func(method, path string, headers map[string]string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(`{}`))
		if strings.HasSuffix(path, "/sync") {
			req = httptest.NewRequest(method, path, strings.NewReader(`{"workers":["p-2"]}`))
		}
		for name, value := range headers {
			req.Header.Set(name, value)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}
	const browser, preview = "X-AO-Browser-Capability", "X-AO-Preview-Capability"
	writes := []string{"/projects/p/staging/sync", "/projects/p/staging/start", "/projects/p/staging/stop"}

	refused := map[string]map[string]string{
		"no credential":                      nil,
		"only claims to be the orchestrator": {caller.Header: "p-1"},
		"worker agent":                       {browser: "agent-p-2", caller.Header: "p-2"},
		"another project's orchestrator":     {browser: "agent-q-1"},
		"terminated orchestrator":            {browser: "agent-p-old"},
		"another project's shell":            {preview: "shell-q-1"},
		"agent token sent as a shell token":  {preview: "agent-p-1"},
		"made up":                            {browser: "nope", preview: "nope"},
	}
	for name, headers := range refused {
		for _, path := range writes {
			if rec := call(http.MethodPost, path, headers); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "STAGING_CAPABILITY_REQUIRED") {
				t.Errorf("%s %s = %d %s", name, path, rec.Code, rec.Body.String())
			}
		}
	}
	if len(svc.writes) != 0 {
		t.Fatalf("a refused request reached staging: %v", svc.writes)
	}

	for name, headers := range map[string]map[string]string{
		"orchestrator":   {browser: "agent-p-1"},
		"person's shell": {preview: "shell-p-2"},
	} {
		for _, path := range writes {
			if rec := call(http.MethodPost, path, headers); rec.Code != http.StatusOK {
				t.Errorf("%s %s = %d %s", name, path, rec.Code, rec.Body.String())
			}
		}
	}
	if len(svc.writes) != 6 {
		t.Fatalf("writes = %v", svc.writes)
	}
	// Reading needs no credential.
	if rec := call(http.MethodGet, "/projects/p/staging", nil); rec.Code != http.StatusOK {
		t.Errorf("status = %d", rec.Code)
	}
}
