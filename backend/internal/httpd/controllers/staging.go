package controllers

import (
	"context"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/staging"
)

// StagingService is the controller-facing view of a project's staging checkout.
type StagingService interface {
	Sync(ctx context.Context, project domain.ProjectID, req staging.SyncRequest) (staging.SyncResult, error)
	Status(ctx context.Context, project domain.ProjectID) (staging.Status, error)
	Start(ctx context.Context, project domain.ProjectID, configuration string) (previewserver.Status, error)
	Stop(ctx context.Context, project domain.ProjectID) (previewserver.Status, error)
}

// StagingCallerSessions reads the session whose shell issued a request.
type StagingCallerSessions interface {
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
}

// StagingController owns the /projects/{projectId}/staging routes.
type StagingController struct {
	Svc      StagingService
	Sessions StagingCallerSessions
}

// Register mounts the staging routes.
func (c *StagingController) Register(r chi.Router) {
	r.Get("/projects/{projectId}/staging", c.status)
	r.Post("/projects/{projectId}/staging/sync", c.sync)
	r.Post("/projects/{projectId}/staging/start", c.start)
	r.Post("/projects/{projectId}/staging/stop", c.stop)
}

func stagingProject(r *http.Request) domain.ProjectID {
	return domain.ProjectID(chi.URLParam(r, "projectId"))
}

// admit refuses a change asked for by a worker's shell: staging belongs to the
// orchestrator and the person.
func (c *StagingController) admit(w http.ResponseWriter, r *http.Request, method, route string) bool {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, method, "/api/v1/projects/{projectId}/"+route)
		return false
	}
	id := caller.From(r.Context())
	if id == "" || c.Sessions == nil {
		return true
	}
	if sess, err := c.Sessions.Get(r.Context(), domain.SessionID(id)); err == nil && sess.Kind == domain.KindWorker {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "STAGING_ORCHESTRATOR_ONLY",
			"Staging is run by the orchestrator. Report your work as done and ask for it to be tested.", nil)
		return false
	}
	return true
}

func (c *StagingController) status(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/projects/{projectId}/staging")
		return
	}
	status, err := c.Svc.Status(r.Context(), stagingProject(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := StagingStatusResponse{
		Branch: status.Branch, OrchestratorSessionID: status.Orchestrator, Workspace: status.Workspace,
		Repos: []StagingRepoStatusResponse{}, Server: previewServerStatusResponse(status.Server),
	}
	for _, repo := range status.Repos {
		includes := repo.Includes
		if includes == nil {
			includes = []string{}
		}
		out.Repos = append(out.Repos, StagingRepoStatusResponse{Path: repo.Path, CurrentBranch: repo.CurrentBranch, Head: repo.Head, Includes: includes})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *StagingController) sync(w http.ResponseWriter, r *http.Request) {
	if !c.admit(w, r, http.MethodPost, "staging/sync") {
		return
	}
	var in StagingSyncRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	req := staging.SyncRequest{Fresh: in.Fresh}
	for _, worker := range in.Workers {
		if worker = strings.TrimSpace(worker); worker == "" {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "STAGING_WORKER_REQUIRED", "A worker id must not be empty", nil)
			return
		}
		req.Workers = append(req.Workers, domain.SessionID(worker))
	}
	for _, number := range in.PRs {
		if number <= 0 {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "STAGING_PR_INVALID", "A PR number must be positive", nil)
			return
		}
		req.PRs = append(req.PRs, number)
	}
	result, err := c.Svc.Sync(r.Context(), stagingProject(r), req)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := StagingSyncResponse{Branch: result.Branch, Workspace: result.Workspace, Repos: []StagingRepoSyncResponse{}, Warnings: result.Warnings}
	if out.Warnings == nil {
		out.Warnings = []string{}
	}
	for _, repo := range result.Repos {
		merged := []StagingMergeResponse{}
		for _, m := range repo.Merged {
			merged = append(merged, StagingMergeResponse{Source: m.Source, Commit: m.Commit, Result: m.Result})
		}
		out.Repos = append(out.Repos, StagingRepoSyncResponse{Path: repo.Path, Base: repo.Base, Head: repo.Head, Merged: merged})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *StagingController) start(w http.ResponseWriter, r *http.Request) {
	if !c.admit(w, r, http.MethodPost, "staging/start") {
		return
	}
	var in StagingStartRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	status, err := c.Svc.Start(r.Context(), stagingProject(r), strings.TrimSpace(in.Configuration))
	if err != nil {
		writePreviewServerError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, previewServerStatusResponse(status))
}

func (c *StagingController) stop(w http.ResponseWriter, r *http.Request) {
	if !c.admit(w, r, http.MethodPost, "staging/stop") {
		return
	}
	status, err := c.Svc.Stop(r.Context(), stagingProject(r))
	if err != nil {
		writePreviewServerError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, previewServerStatusResponse(status))
}
