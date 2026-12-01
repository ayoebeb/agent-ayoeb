package controllers

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/disk"
)

// DiskReportService runs the read-only disk report on request.
type DiskReportService interface {
	State() disk.State
	Start() disk.State
	Cancel() disk.State
}

// DiskReportController owns the /disk-report routes. None of them changes
// anything on disk.
type DiskReportController struct {
	Svc DiskReportService
}

// Register mounts the routes.
func (c *DiskReportController) Register(r chi.Router) {
	r.Get("/disk-report", c.state)
	r.Post("/disk-report", c.start)
	r.Delete("/disk-report", c.cancel)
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
