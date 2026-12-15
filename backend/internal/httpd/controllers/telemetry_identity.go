package controllers

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// TelemetryIdentityController lets a paired phone adopt the desktop's telemetry
// identity and opt-out. Like EndpointsController it sits outside /api/v1/mobile
// (404 on the LAN socket) and is authenticated: the identity names a person.
type TelemetryIdentityController struct {
	Source           ports.TelemetryIdentityStore
	LifetimeSessions func(context.Context) (int64, error)
	// Allow is false in production: remote telemetry is hard off, so a paired
	// phone is always told it is opted out and sends nothing.
	Allow bool
}

// Register mounts the telemetry identity route on the supplied router.
func (c *TelemetryIdentityController) Register(r chi.Router) {
	r.Get("/telemetry/identity", c.get)
}

func (c *TelemetryIdentityController) get(w http.ResponseWriter, r *http.Request) {
	// Hard off needs no identity store, so it answers before the store is
	// consulted: an unreadable identity file must not leave a phone with a 501
	// (which it reads as "unknown" and keeps sending).
	if !c.Allow {
		envelope.WriteJSON(w, http.StatusOK, TelemetryIdentityResponse{OptedOut: true})
		return
	}
	if c.Source == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/telemetry/identity")
		return
	}
	snap := c.Source.Snapshot()
	resp := TelemetryIdentityResponse{OptedOut: snap.OptedOut}
	if !snap.OptedOut {
		resp.DistinctID = snap.DistinctID()
		resp.InstallID = snap.InstallID
		resp.CloudUserID, resp.GitHubLogin = snap.CloudUserID, snap.GitHubLogin
		if snap.CloudUserKnown {
			signedIn := snap.CloudUserID != ""
			resp.IsSignedIn = &signedIn
		}
		if c.LifetimeSessions != nil {
			if count, err := c.LifetimeSessions(r.Context()); err == nil {
				resp.LifetimeSessions = &count
			}
		}
	}
	envelope.WriteJSON(w, http.StatusOK, resp)
}
