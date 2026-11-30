package controllers

import (
	"context"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/staging"
)

// StagingService is the controller-facing view of a project's staging checkout.
type StagingService interface {
	Sync(ctx context.Context, project domain.ProjectID, req staging.SyncRequest) (staging.SyncResult, error)
	Status(ctx context.Context, project domain.ProjectID) (staging.Status, error)
	Start(ctx context.Context, project domain.ProjectID, configuration string) (previewserver.Status, error)
	Stop(ctx context.Context, project domain.ProjectID) (previewserver.Status, error)
}

// StagingSessions lists a project's sessions, whose credentials a staging
// write is verified against.
type StagingSessions interface {
	List(ctx context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error)
}

// StagingOwnerShells verifies the credential of a terminal tab the person
// opened from the desktop app.
type StagingOwnerShells interface {
	ValidOwnerCapability(ctx context.Context, sessionID domain.SessionID, token string) (bool, error)
}

// StagingController owns the /projects/{projectId}/staging routes.
type StagingController struct {
	Svc      StagingService
	Sessions StagingSessions
	// Capabilities verifies an agent session's credential, and Shells the one
	// held by a terminal tab the person opened.
	Capabilities SessionCapabilityValidator
	Shells       StagingOwnerShells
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

// admit lets only a verified caller change staging: the project's orchestrator,
// by its agent credential, or the person, by the credential of a terminal tab
// they opened from the desktop app in one of the project's sessions. Neither the
// caller header nor holding some shell's preview token is evidence of that.
func (c *StagingController) admit(w http.ResponseWriter, r *http.Request, method, route string) bool {
	if c.Svc == nil || c.Sessions == nil || c.Capabilities == nil {
		apispec.NotImplemented(w, r, method, "/api/v1/projects/{projectId}/"+route)
		return false
	}
	agent := strings.TrimSpace(r.Header.Get(browserCapabilityHeader))
	shell := strings.TrimSpace(r.Header.Get("X-AO-Preview-Capability"))
	if agent != "" || shell != "" {
		sessions, err := c.Sessions.List(r.Context(), sessionsvc.ListFilter{ProjectID: stagingProject(r)})
		if err != nil {
			envelope.WriteError(w, r, err)
			return false
		}
		for _, sess := range sessions {
			if sess.IsTerminated {
				continue
			}
			if agent != "" && sess.Kind == domain.KindOrchestrator &&
				c.Capabilities.Valid(sess.ID, agent, sess.Metadata.BrowserCapabilityVerifier) {
				return true
			}
			if shell != "" && c.Shells != nil {
				valid, err := c.Shells.ValidOwnerCapability(r.Context(), sess.ID, shell)
				if err != nil {
					envelope.WriteError(w, r, err)
					return false
				}
				if valid {
					return true
				}
			}
		}
	}
	envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "STAGING_CAPABILITY_REQUIRED",
		"Staging can only be changed by this project's orchestrator, or by you from a terminal tab of one of its sessions "+
			"that you opened in the Orchestrator desktop app on this computer (open a new tab if it predates the last restart). "+
			"A worker reports its work as done and asks for testing.", nil)
	return false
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
