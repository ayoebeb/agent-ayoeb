package controllers

import (
	"context"
	"errors"
	"mime"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/localshare"
)

// LocalShareService shares one localhost port of this PC on the tailnet.
type LocalShareService interface {
	Share(ctx context.Context, port int) (localshare.Result, error)
}

// PhoneLinksController lets the phone ask the PC to share a localhost page.
//
// Like the endpoints route it is not under /api/v1/mobile, which lanControlBlock
// 404s on the only listener a phone can reach. It answers only requests that
// came in on the authenticated LAN listener, so a web page open on the PC
// cannot make the daemon share a port.
type PhoneLinksController struct {
	Svc LocalShareService
}

// Register mounts the phone-links routes on the supplied router.
func (c *PhoneLinksController) Register(r chi.Router) {
	r.Post("/phone-links/share", c.share)
}

func (c *PhoneLinksController) share(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/phone-links/share")
		return
	}
	if !requestscope.IsLAN(r.Context()) {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "PHONE_ONLY", "Only a paired phone can share a page.", nil)
		return
	}
	// A body that is not JSON could be sent by a plain form from any web page.
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		envelope.WriteAPIError(w, r, http.StatusUnsupportedMediaType, "bad_request", "INVALID_CONTENT_TYPE", "Send application/json.", nil)
		return
	}
	var in PhoneLinkShareRequest
	r.Body = http.MaxBytesReader(w, r.Body, 1024)
	if err := decodeJSONStrict(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	res, err := c.Svc.Share(r.Context(), in.Port)
	switch {
	case err == nil:
		envelope.WriteJSON(w, http.StatusOK, PhoneLinkShareResponse{Port: res.Port, HTTPSPort: res.HTTPSPort, Origin: res.Origin})
	case errors.Is(err, localshare.ErrInvalidPort):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_PORT", "That is not a valid port.", nil)
	case errors.Is(err, localshare.ErrPortRefused):
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "PORT_REFUSED", "This address belongs to Ayo itself and cannot be opened here.", nil)
	case errors.Is(err, localshare.ErrNothingRunning):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "NOTHING_RUNNING", "Nothing is running on that port on your PC.", nil)
	case errors.Is(err, localshare.ErrTailscaleUnavailable), errors.Is(err, localshare.ErrNoFreePort):
		envelope.WriteAPIError(w, r, http.StatusServiceUnavailable, "unavailable", "TAILSCALE_UNAVAILABLE", "Tailscale is not available on your PC, so this page cannot be shared.", nil)
	default:
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "SHARE_FAILED", "Could not share this page.", nil)
	}
}
