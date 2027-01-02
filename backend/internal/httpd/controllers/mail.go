package controllers

import (
	"context"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	mailsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/mail"
)

// MailService is the controller-facing contract of reading the owner's mail.
type MailService interface {
	State(ctx context.Context) (mailsvc.State, error)
	CheckClient(idField, secretField string) []mailsvc.Problem
	SaveClient(ctx context.Context, idField, secretField string) error
	SetNotifySender(ctx context.Context, on bool) error
	SetUnderstandMail(ctx context.Context, on bool) error
	Understood(ctx context.Context) ([]mailsvc.UnderstoodView, error)
	BeginSignIn(ctx context.Context) (mailsvc.SignInStart, error)
	SignInStatus(id string) (mailsvc.SignInState, bool)
	RemoveAccount(ctx context.Context, id string) error
	Wipe(ctx context.Context) error
}

// MailController owns the mail settings routes. They belong to this computer's
// app only: signing in opens a browser here, and the page holds mail addresses, so
// the phone's listener never serves them and they need the user-client gate.
type MailController struct {
	Svc            MailService
	UserClientGate func(http.Handler) http.Handler
}

// Register mounts the routes.
func (c *MailController) Register(r chi.Router) {
	r.Get("/mail", c.userClient(c.get))
	r.Post("/mail/client/check", c.userClient(c.check))
	r.Put("/mail/client", c.userClient(c.saveClient))
	r.Patch("/mail", c.userClient(c.update))
	r.Get("/mail/understood", c.userClient(c.understood))
	r.Post("/mail/sign-in", c.userClient(c.signIn))
	r.Get("/mail/sign-in/{signInId}", c.userClient(c.signInStatus))
	r.Delete("/mail/accounts/{accountId}", c.userClient(c.removeAccount))
	r.Delete("/mail", c.userClient(c.wipe))
}

func (c *MailController) userClient(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if c.UserClientGate == nil {
			envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "MAIL_USER_CLIENT_REQUIRED",
				"The mail settings can only be read and changed from the Orchestrator app", nil)
			return
		}
		c.UserClientGate(h).ServeHTTP(w, r)
	}
}

// MailAccountResponse is one mailbox that is read.
type MailAccountResponse struct {
	ID        string    `json:"id"`
	Email     string    `json:"email"`
	Status    string    `json:"status" enum:"ok,needs_signin"`
	Note      string    `json:"note,omitempty"`
	CheckedAt time.Time `json:"checkedAt"`
}

// MailResponse is what the mail settings page shows. It never holds a secret.
type MailResponse struct {
	SecureStorage       bool                  `json:"secureStorage" description:"False when this system cannot keep a sign-in safely. Nothing is read then."`
	ClientConfigured    bool                  `json:"clientConfigured"`
	ClientHint          string                `json:"clientHint,omitempty" description:"The start of the client id, enough to recognise it."`
	NotifySender        bool                  `json:"notifySender" description:"Put the sender's name in the notice about a reply."`
	UnderstandAvailable bool                  `json:"understandAvailable" description:"False when this app cannot run the chat without tools, so the understand-mail switch does nothing."`
	UnderstandMail      bool                  `json:"understandMail" description:"The assistant may look at the sender, the subject and the first lines of a mail (they go to Claude). Codes and bank mail never do. Off by default."`
	Accounts            []MailAccountResponse `json:"accounts"`
	KeptCount           int                   `json:"keptCount" description:"Updates mails (orders, invoices) kept as sender and subject for the morning card."`
}

// MailClientRequest is the client of the owner's own Google project. The id field
// may also hold the whole downloaded file.
type MailClientRequest struct {
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret,omitempty"`
}

// MailProblemResponse says in plain Dutch what is wrong with one field.
type MailProblemResponse struct {
	Field string `json:"field,omitempty" enum:"client_id,client_secret"`
	Text  string `json:"text"`
}

// MailCheckResponse is the result of the format check: no problems means it looks right.
type MailCheckResponse struct {
	Problems []MailProblemResponse `json:"problems"`
}

// UpdateMailRequest changes a setting. A field left out stays as it is.
type UpdateMailRequest struct {
	NotifySender   *bool `json:"notifySender,omitempty"`
	UnderstandMail *bool `json:"understandMail,omitempty"`
}

// UnderstoodMailResponse is one mail the assistant looked at, for the owner only.
type UnderstoodMailResponse struct {
	Sender     string    `json:"sender"`
	Category   string    `json:"category" enum:"ask,pay,date,delivery,info"`
	Text       string    `json:"text" description:"The line made by code from the category and the sender. This is also what the Stand shows."`
	Summary    string    `json:"summary,omitempty" description:"The model's own one-line summary of the mail. It is never on the Stand; show it only to the owner, marked as a summary."`
	ReceivedAt time.Time `json:"receivedAt"`
}

// UnderstoodMailListResponse lists the last days' understood mail.
type UnderstoodMailListResponse struct {
	Mails []UnderstoodMailResponse `json:"mails"`
}

// MailSignInResponse is the address to open to sign in, and the id to ask about.
type MailSignInResponse struct {
	ID  string `json:"id"`
	URL string `json:"url"`
}

// MailSignInParams addresses one sign-in.
type MailSignInParams struct {
	SignInID string `path:"signInId"`
}

// MailSignInStatusResponse is how a sign-in is doing.
type MailSignInStatusResponse struct {
	State   string `json:"state" enum:"waiting,done,failed"`
	Message string `json:"message,omitempty"`
	Email   string `json:"email,omitempty"`
}

// MailAccountParams addresses one mailbox.
type MailAccountParams struct {
	AccountID string `path:"accountId"`
}

func (c *MailController) ready(w http.ResponseWriter, r *http.Request, method, path string) bool {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, method, path)
		return false
	}
	return true
}

func (c *MailController) respondState(w http.ResponseWriter, r *http.Request) {
	st, err := c.Svc.State(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := MailResponse{
		SecureStorage: st.SecureStorage, ClientConfigured: st.ClientConfigured, ClientHint: st.ClientHint,
		NotifySender: st.NotifySender, UnderstandMail: st.UnderstandMail, UnderstandAvailable: st.UnderstandAvailable, KeptCount: st.KeptCount, Accounts: []MailAccountResponse{},
	}
	for _, a := range st.Accounts {
		out.Accounts = append(out.Accounts, MailAccountResponse{ID: a.ID, Email: a.Email, Status: string(a.Status), Note: a.Note, CheckedAt: a.CheckedAt})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *MailController) get(w http.ResponseWriter, r *http.Request) {
	if c.ready(w, r, "GET", "/api/v1/mail") {
		c.respondState(w, r)
	}
}

func (c *MailController) check(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "POST", "/api/v1/mail/client/check") {
		return
	}
	var req MailClientRequest
	if !decodeConversationBodyLimit(w, r, &req, 64<<10) {
		return
	}
	out := MailCheckResponse{Problems: []MailProblemResponse{}}
	for _, p := range c.Svc.CheckClient(req.ClientID, req.ClientSecret) {
		out.Problems = append(out.Problems, MailProblemResponse{Field: p.Field, Text: p.Text})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *MailController) saveClient(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "PUT", "/api/v1/mail/client") {
		return
	}
	var req MailClientRequest
	if !decodeConversationBodyLimit(w, r, &req, 64<<10) {
		return
	}
	if err := c.Svc.SaveClient(r.Context(), req.ClientID, req.ClientSecret); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	c.respondState(w, r)
}

func (c *MailController) update(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "PATCH", "/api/v1/mail") {
		return
	}
	var req UpdateMailRequest
	if !decodeConversationBodyLimit(w, r, &req, 4<<10) {
		return
	}
	if req.NotifySender != nil {
		if err := c.Svc.SetNotifySender(r.Context(), *req.NotifySender); err != nil {
			envelope.WriteError(w, r, err)
			return
		}
	}
	if req.UnderstandMail != nil {
		if err := c.Svc.SetUnderstandMail(r.Context(), *req.UnderstandMail); err != nil {
			envelope.WriteError(w, r, err)
			return
		}
	}
	c.respondState(w, r)
}

func (c *MailController) understood(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "GET", "/api/v1/mail/understood") {
		return
	}
	list, err := c.Svc.Understood(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := UnderstoodMailListResponse{Mails: []UnderstoodMailResponse{}}
	for _, m := range list {
		out.Mails = append(out.Mails, UnderstoodMailResponse{Sender: m.Sender, Category: string(m.Category), Text: m.Text, Summary: m.Summary, ReceivedAt: m.ReceivedAt})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *MailController) signIn(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "POST", "/api/v1/mail/sign-in") {
		return
	}
	start, err := c.Svc.BeginSignIn(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, MailSignInResponse{ID: start.ID, URL: start.URL})
}

func (c *MailController) signInStatus(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "GET", "/api/v1/mail/sign-in/{signInId}") {
		return
	}
	st, ok := c.Svc.SignInStatus(chi.URLParam(r, "signInId"))
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "MAIL_SIGNIN_UNKNOWN", "Dit inloggen loopt niet meer. Begin opnieuw.", nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, MailSignInStatusResponse{State: st.State, Message: st.Message, Email: st.Email})
}

func (c *MailController) removeAccount(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "DELETE", "/api/v1/mail/accounts/{accountId}") {
		return
	}
	if err := c.Svc.RemoveAccount(r.Context(), chi.URLParam(r, "accountId")); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	c.respondState(w, r)
}

func (c *MailController) wipe(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "DELETE", "/api/v1/mail") {
		return
	}
	if err := c.Svc.Wipe(r.Context()); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	c.respondState(w, r)
}
