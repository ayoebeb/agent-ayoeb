package controllers

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/disk"
)

// DiskReportService runs the read-only disk report on request, and the cleanup
// the user asks for.
type DiskReportService interface {
	State() disk.State
	Start() disk.State
	Cancel() disk.State
	CleanState() disk.CleanState
	CleanOperation(id string) (disk.CleanState, error)
	PlanCleanup() (disk.CleanState, error)
	ApplyCleanup(planID string) (disk.CleanState, error)
	CancelCleanup(id string) (disk.CleanState, error)
}

// DiskCleanupOperationQuery selects one cleanup operation.
type DiskCleanupOperationQuery struct {
	Operation string `query:"operation,omitempty" description:"Id of the plan or apply operation, as its POST returned it. Required to cancel."`
}

// ApplyDiskCleanupRequest names the plan to apply.
type ApplyDiskCleanupRequest struct {
	PlanID string `json:"planId" description:"Id of the plan shown to the user."`
}

// DiskReportController owns the /disk-report and /disk-cleanup routes. The only
// one that removes anything is POST /disk-cleanup/apply.
type DiskReportController struct {
	Svc DiskReportService
}

// Register mounts the routes.
func (c *DiskReportController) Register(r chi.Router) {
	r.Get("/disk-report", c.state)
	r.Post("/disk-report", c.start)
	r.Delete("/disk-report", c.cancel)
	r.Get("/disk-cleanup", c.cleanState)
	r.Post("/disk-cleanup", c.plan)
	r.Post("/disk-cleanup/apply", c.apply)
	r.Delete("/disk-cleanup", c.cancelCleanup)
}

func (c *DiskReportController) cleanState(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/disk-cleanup")
		return
	}
	operation := r.URL.Query().Get("operation")
	if operation == "" {
		envelope.WriteJSON(w, http.StatusOK, c.Svc.CleanState())
		return
	}
	state, err := c.Svc.CleanOperation(operation)
	writeCleanState(w, r, http.StatusOK, state, err)
}

func (c *DiskReportController) plan(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/disk-cleanup")
		return
	}
	state, err := c.Svc.PlanCleanup()
	writeCleanState(w, r, http.StatusAccepted, state, err)
}

func (c *DiskReportController) apply(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/disk-cleanup/apply")
		return
	}
	var request ApplyDiskCleanupRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&request); err != nil || request.PlanID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "DISK_CLEANUP_PLAN_ID_REQUIRED", "planId is required", nil)
		return
	}
	state, err := c.Svc.ApplyCleanup(request.PlanID)
	writeCleanState(w, r, http.StatusAccepted, state, err)
}

func (c *DiskReportController) cancelCleanup(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodDelete, "/api/v1/disk-cleanup")
		return
	}
	operation := r.URL.Query().Get("operation")
	if operation == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "DISK_CLEANUP_OPERATION_ID_REQUIRED", "operation is required", nil)
		return
	}
	state, err := c.Svc.CancelCleanup(operation)
	writeCleanState(w, r, http.StatusOK, state, err)
}

func writeCleanState(w http.ResponseWriter, r *http.Request, status int, state disk.CleanState, err error) {
	switch {
	case errors.Is(err, disk.ErrPlanNotFound):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "DISK_CLEANUP_PLAN_NOT_FOUND", err.Error(), nil)
	case errors.Is(err, disk.ErrOperationNotFound):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "DISK_CLEANUP_OPERATION_NOT_FOUND", err.Error(), nil)
	case errors.Is(err, disk.ErrPlanExpired):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "DISK_CLEANUP_PLAN_EXPIRED", err.Error(), nil)
	case errors.Is(err, disk.ErrCleanBusy):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "DISK_CLEANUP_RUNNING", err.Error(), nil)
	case err != nil:
		envelope.WriteError(w, r, err)
	default:
		envelope.WriteJSON(w, status, state)
	}
}

func (c *DiskReportController) state(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/disk-report")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.Svc.State())
}

func (c *DiskReportController) start(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/disk-report")
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, c.Svc.Start())
}

func (c *DiskReportController) cancel(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodDelete, "/api/v1/disk-report")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, c.Svc.Cancel())
}
