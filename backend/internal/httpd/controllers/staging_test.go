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
	"github.com/aoagents/agent-orchestrator/backend/internal/service/staging"
)

type fakeStagingService struct {
	synced []staging.SyncRequest
}

func (f *fakeStagingService) Sync(_ context.Context, _ domain.ProjectID, req staging.SyncRequest) (staging.SyncResult, error) {
	f.synced = append(f.synced, req)
	return staging.SyncResult{Branch: "ao/staging"}, nil
}

func (f *fakeStagingService) Status(context.Context, domain.ProjectID) (staging.Status, error) {
	return staging.Status{Branch: "ao/staging"}, nil
}

func (f *fakeStagingService) Start(context.Context, domain.ProjectID, string) (previewserver.Status, error) {
	return previewserver.Status{State: previewserver.StateReady}, nil
}

func (f *fakeStagingService) Stop(context.Context, domain.ProjectID) (previewserver.Status, error) {
	return previewserver.Status{State: previewserver.StateStopped}, nil
}

type fakeStagingCallers map[domain.SessionID]domain.SessionKind

func (f fakeStagingCallers) Get(_ context.Context, id domain.SessionID) (domain.Session, error) {
	sess := domain.Session{}
	sess.ID, sess.Kind = id, f[id]
	return sess, nil
}

func TestStagingRefusesWorkerCallers(t *testing.T) {
	svc := &fakeStagingService{}
	router := chi.NewRouter()
	router.Use(caller.Middleware)
	(&controllers.StagingController{Svc: svc, Sessions: fakeStagingCallers{"w-2": domain.KindWorker, "o-1": domain.KindOrchestrator}}).Register(router)

	call := func(method, path, from string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(`{"workers":["w-2"]}`))
		if method == http.MethodGet || strings.HasSuffix(path, "/stop") {
			req = httptest.NewRequest(method, path, strings.NewReader(`{}`))
		} else if strings.HasSuffix(path, "/start") {
			req = httptest.NewRequest(method, path, strings.NewReader(`{"configuration":"web"}`))
		}
		if from != "" {
			req.Header.Set(caller.Header, from)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	for _, path := range []string{"/projects/p/staging/sync", "/projects/p/staging/start", "/projects/p/staging/stop"} {
		if rec := call(http.MethodPost, path, "w-2"); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "STAGING_ORCHESTRATOR_ONLY") {
			t.Errorf("worker %s = %d %s", path, rec.Code, rec.Body.String())
		}
		for _, from := range []string{"o-1", ""} {
			if rec := call(http.MethodPost, path, from); rec.Code != http.StatusOK {
				t.Errorf("%q %s = %d %s", from, path, rec.Code, rec.Body.String())
			}
		}
	}
	if len(svc.synced) != 2 || len(svc.synced[0].Workers) != 1 {
		t.Fatalf("synced = %+v", svc.synced)
	}
	if rec := call(http.MethodGet, "/projects/p/staging", "w-2"); rec.Code != http.StatusOK {
		t.Errorf("worker status = %d", rec.Code)
	}
}
