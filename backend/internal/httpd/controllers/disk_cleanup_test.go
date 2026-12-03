package controllers

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/service/disk"
)

type fakeDiskCleanup struct {
	DiskReportService
	cancelled []string
}

func (f *fakeDiskCleanup) CleanState() disk.CleanState {
	return disk.CleanState{OperationID: "latest"}
}

func (f *fakeDiskCleanup) CleanOperation(id string) (disk.CleanState, error) {
	if id != "op1" {
		return disk.CleanState{}, disk.ErrOperationNotFound
	}
	return disk.CleanState{OperationID: id}, nil
}

func (f *fakeDiskCleanup) PlanCleanup() (disk.CleanState, error) {
	return disk.CleanState{}, disk.ErrCleanBusy
}

func (f *fakeDiskCleanup) CancelCleanup(id string) (disk.CleanState, error) {
	f.cancelled = append(f.cancelled, id)
	return f.CleanOperation(id)
}

func TestDiskCleanupRoutesAddressOneOperation(t *testing.T) {
	service := &fakeDiskCleanup{}
	router := chi.NewRouter()
	(&DiskReportController{Svc: service}).Register(router)
	for _, test := range []struct {
		method, target string
		status         int
		body           string
	}{
		{http.MethodGet, "/disk-cleanup", http.StatusOK, `"latest"`},
		{http.MethodGet, "/disk-cleanup?operation=op1", http.StatusOK, `"op1"`},
		{http.MethodGet, "/disk-cleanup?operation=gone", http.StatusNotFound, "DISK_CLEANUP_OPERATION_NOT_FOUND"},
		{http.MethodPost, "/disk-cleanup", http.StatusConflict, "DISK_CLEANUP_RUNNING"},
		{http.MethodDelete, "/disk-cleanup", http.StatusBadRequest, "DISK_CLEANUP_OPERATION_ID_REQUIRED"},
		{http.MethodDelete, "/disk-cleanup?operation=op1", http.StatusOK, `"op1"`},
	} {
		response := httptest.NewRecorder()
		router.ServeHTTP(response, httptest.NewRequest(test.method, test.target, nil))
		if response.Code != test.status || !strings.Contains(response.Body.String(), test.body) {
			t.Errorf("%s %s = %d %s", test.method, test.target, response.Code, response.Body)
		}
	}
	if len(service.cancelled) != 1 || service.cancelled[0] != "op1" {
		t.Fatalf("cancelled = %v", service.cancelled)
	}
}
