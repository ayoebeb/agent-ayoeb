package controllers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/push/webpush"
)

// WebPushService is the controller-facing contract of the phone web app's
// notifications. *webpush.Service satisfies it.
type WebPushService interface {
	PublicKey() string
	Subscribe(in webpush.Input) (webpush.Subscription, error)
	Unsubscribe(endpoint string) (bool, error)
	SendTest(ctx context.Context, endpoint string) (webpush.Outcome, error)
	// SetViewing records which card a phone has open (none when id is empty) and
	// reports whether the endpoint is subscribed.
	SetViewing(endpoint, kind string, project domain.ProjectID, id string) bool
}

// WebPushController owns the /webpush routes: the phone web app subscribes to
// notifications, changes its quiet hours, asks for a test message and leaves.
// Only a person's client may use them (the paired phone, the desktop app); an
// agent or the CLI may not, because a subscription decides where messages go.
// The subscription's endpoint and keys are never returned, only the public key
// a browser needs to subscribe.
type WebPushController struct {
	Svc            WebPushService
	UserClientGate func(http.Handler) http.Handler
}

// Register mounts the routes.
func (c *WebPushController) Register(r chi.Router) {
	r.Get("/webpush/config", c.userClient(c.config))
	r.Post("/webpush/subscription", c.userClient(c.subscribe))
	r.Post("/webpush/subscription/remove", c.userClient(c.remove))
	r.Post("/webpush/test", c.userClient(c.test))
	r.Post("/webpush/viewing", c.userClient(c.viewing))
}

// viewing tells the daemon which card the phone has open, so it does not
// announce that card. The phone renews it while the card stays open; it lapses
// on its own after a couple of minutes.
func (c *WebPushController) viewing(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/webpush/viewing")
		return
	}
	var req WebPushViewingRequest
	if !decodeWebPush(w, r, &req) {
		return
	}
	known := c.Svc.SetViewing(req.Endpoint, req.Kind, domain.ProjectID(req.ProjectID), req.ID)
	envelope.WriteJSON(w, http.StatusOK, WebPushViewingResponse{Subscribed: known})
}

func (c *WebPushController) userClient(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if c.UserClientGate == nil {
			envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "WEBPUSH_USER_CLIENT_REQUIRED",
				"Notifications can only be managed from the phone app or the desktop app", nil)
			return
		}
		c.UserClientGate(h).ServeHTTP(w, r)
	}
}

// maxWebPushBody bounds a request: a subscription is well under a kilobyte.
const maxWebPushBody = 16 << 10

func decodeWebPush(w http.ResponseWriter, r *http.Request, into any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxWebPushBody))
	if err := dec.Decode(into); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return false
	}
	return true
}

func (c *WebPushController) config(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		envelope.WriteJSON(w, http.StatusOK, WebPushConfigResponse{})
		return
	}
	envelope.WriteJSON(w, http.StatusOK, WebPushConfigResponse{Available: true, PublicKey: c.Svc.PublicKey()})
}

func (c *WebPushController) subscribe(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/webpush/subscription")
		return
	}
	var req WebPushSubscribeRequest
	if !decodeWebPush(w, r, &req) {
		return
	}
	sub, err := c.Svc.Subscribe(webpush.Input{
		Endpoint: req.Endpoint, P256dh: req.Keys.P256dh, Auth: req.Keys.Auth, AppURL: req.AppURL,
		Timezone: req.Timezone, QuietFrom: req.QuietFrom, QuietTo: req.QuietTo,
	})
	if err != nil {
		// The message is fixed: an error of the store never goes out, so a phone
		// never gets its own endpoint or keys echoed back.
		code, message := "WEBPUSH_INVALID_SUBSCRIPTION", "This subscription is not valid"
		if errors.Is(err, webpush.ErrEndpointNotAllowed) {
			code, message = "WEBPUSH_ENDPOINT_NOT_ALLOWED", "This push service is not supported"
		}
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", code, message, nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, WebPushSubscriptionResponse{
		ID: sub.ID, Timezone: sub.Timezone, QuietFrom: sub.QuietFrom, QuietTo: sub.QuietTo,
	})
}

func (c *WebPushController) remove(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/webpush/subscription/remove")
		return
	}
	var req WebPushEndpointRequest
	if !decodeWebPush(w, r, &req) {
		return
	}
	removed, err := c.Svc.Unsubscribe(req.Endpoint)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "WEBPUSH_REMOVE",
			"Could not remove the subscription", nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, WebPushRemoveResponse{Removed: removed})
}

func (c *WebPushController) test(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/webpush/test")
		return
	}
	var req WebPushEndpointRequest
	if !decodeWebPush(w, r, &req) {
		return
	}
	outcome, err := c.Svc.SendTest(r.Context(), req.Endpoint)
	if errors.Is(err, webpush.ErrUnknownSubscription) {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "WEBPUSH_NOT_SUBSCRIBED",
			"This phone is not subscribed", nil)
		return
	}
	// A push service that could not be reached is an answer, not a server error:
	// the phone says so in plain words.
	envelope.WriteJSON(w, http.StatusOK, WebPushTestResponse{Outcome: string(outcome)})
}
