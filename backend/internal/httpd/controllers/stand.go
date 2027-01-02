package controllers

import (
	"context"
	"net/http"
	"net/url"
	"regexp"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	standsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

// StandService is the controller-facing contract of the Stand screen.
type StandService interface {
	List(ctx context.Context, filter standsvc.ListFilter) (standsvc.View, error)
	Set(ctx context.Context, sessionID domain.SessionID, in standsvc.SetInput) (domain.StandItem, standsvc.SetOutcome, error)
	Remove(ctx context.Context, sessionID domain.SessionID, id string) (bool, error)
	Answer(ctx context.Context, project domain.ProjectID, id string, in standsvc.AnswerInput) (domain.StandItem, error)
	Dismiss(ctx context.Context, project domain.ProjectID, id, revision string) error
	Keep(ctx context.Context, project domain.ProjectID, id, revision string) error
}

// StandController owns the Stand screen routes. Orchestrators set and remove
// items from this computer; the owner reads, answers and dismisses them, here or from a
// paired phone or another desktop.
type StandController struct {
	Svc StandService
	// UserClientGate admits only a person's client: the desktop renderer with its
	// command-run key, or a paired phone or desktop. Every answer and dismissal
	// passes it, because only the user may do either; reading passes it on the
	// LAN listener. Without one both are refused there.
	UserClientGate func(http.Handler) http.Handler
}

// Register mounts the routes. The /stand/sessions routes are not reachable
// through the LAN listener at all.
func (c *StandController) Register(r chi.Router) {
	r.Get("/stand", c.onLAN(c.list))
	r.Post("/stand/projects/{projectId}/items/{itemId}/answer", c.userClient(c.answer))
	r.Post("/stand/projects/{projectId}/items/{itemId}/dismiss", c.userClient(c.dismiss))
	r.Post("/stand/projects/{projectId}/items/{itemId}/keep", c.userClient(c.keep))
	r.Put("/stand/sessions/{sessionId}/items/{itemId}", c.set)
	r.Delete("/stand/sessions/{sessionId}/items/{itemId}", c.remove)
}

// onLAN requires the user-client gate of a request that came in over the LAN.
// Loopback reads are open: the ao CLI and agents list the Stand.
func (c *StandController) onLAN(h http.HandlerFunc) http.HandlerFunc {
	gated := c.userClient(h)
	return func(w http.ResponseWriter, r *http.Request) {
		if !requestscope.IsLAN(r.Context()) {
			h(w, r)
			return
		}
		gated(w, r)
	}
}

// userClient requires the user-client gate on either listener.
func (c *StandController) userClient(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if c.UserClientGate == nil {
			envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "STAND_USER_CLIENT_REQUIRED",
				"The Stand can only be read and answered from the Orchestrator app", nil)
			return
		}
		c.UserClientGate(h).ServeHTTP(w, r)
	}
}

func (c *StandController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/stand")
		return
	}
	view, err := c.Svc.List(r.Context(), standsvc.ListFilter{
		ProjectID: domain.ProjectID(r.URL.Query().Get("projectId")),
		SessionID: domain.SessionID(r.URL.Query().Get("sessionId")),
	})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	remote := requestscope.IsLAN(r.Context())
	out := StandResponse{
		Items: make([]StandItemResponse, 0, len(view.Items)),
		Auto:  make([]StandAutoItemResponse, 0, len(view.Auto)),
	}
	for _, item := range view.Items {
		out.Items = append(out.Items, standItemResponse(item.StandItem, item.ProjectName, remote))
	}
	for _, item := range view.Auto {
		out.Auto = append(out.Auto, standAutoItemResponse(item, remote))
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *StandController) set(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/stand/sessions/{sessionId}/items/{itemId}")
		return
	}
	var req SetStandItemRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	in := standsvc.SetInput{
		ID: chi.URLParam(r, "itemId"), Group: domain.StandGroup(req.Group), Title: req.Title, Detail: req.Detail,
		Who: req.Who, Link: req.Link, Command: req.Command, Confirm: req.Confirm,
		Category: domain.StandCategory(req.Category), Due: req.Due,
	}
	for _, option := range req.Options {
		in.Options = append(in.Options, domain.StandOption{Label: option.Label, Recommended: option.Recommended})
	}
	item, outcome, err := c.Svc.Set(r.Context(), sessionID(r), in)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SetStandItemResponse{Outcome: string(outcome), Item: standItemResponse(item, "", false)})
}

func (c *StandController) remove(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/stand/sessions/{sessionId}/items/{itemId}")
		return
	}
	removed, err := c.Svc.Remove(r.Context(), sessionID(r), chi.URLParam(r, "itemId"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, RemoveStandItemResponse{Removed: removed})
}

func (c *StandController) answer(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/stand/projects/{projectId}/items/{itemId}/answer")
		return
	}
	var req AnswerStandItemRequest
	if !decodeConversationBodyLimit(w, r, &req, maxSpawnBodyBytes) {
		return
	}
	attachments, attachErr := decodeSpawnAttachments(req.Attachments)
	if attachErr != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", attachErr.code, attachErr.message, nil)
		return
	}
	in := standsvc.AnswerInput{Kind: standsvc.AnswerKind(req.Kind), Option: req.Option, Text: req.Text, Attachments: attachments, Revision: req.Revision}
	item, err := c.Svc.Answer(r.Context(), standProject(r), chi.URLParam(r, "itemId"), in)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, AnswerStandItemResponse{
		Item: standItemResponse(item, "", requestscope.IsLAN(r.Context())),
	})
}

func (c *StandController) dismiss(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/stand/projects/{projectId}/items/{itemId}/dismiss")
		return
	}
	var req DismissStandItemRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if err := c.Svc.Dismiss(r.Context(), standProject(r), chi.URLParam(r, "itemId"), req.Revision); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, DismissStandItemResponse{Dismissed: true})
}

func (c *StandController) keep(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/stand/projects/{projectId}/items/{itemId}/keep")
		return
	}
	var req KeepStandItemRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if err := c.Svc.Keep(r.Context(), standProject(r), chi.URLParam(r, "itemId"), req.Revision); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, KeepStandItemResponse{Kept: true})
}

// standProject is the project in the path; the projectless scope arrives escaped.
func standProject(r *http.Request) domain.ProjectID {
	raw := chi.URLParam(r, "projectId")
	if project, err := url.PathUnescape(raw); err == nil {
		return domain.ProjectID(project)
	}
	return domain.ProjectID(raw)
}

var standEmailPattern = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`)

// standText is agent-written text as it is served: another computer or a phone
// gets email addresses masked, as the account routes do.
func standText(text string, remote bool) string {
	if !remote {
		return text
	}
	return standEmailPattern.ReplaceAllStringFunc(text, maskEmail)
}

func standItemResponse(item domain.StandItem, projectName string, remote bool) StandItemResponse {
	out := StandItemResponse{
		ProjectID: string(item.ProjectID), ProjectName: projectName, SessionID: string(item.SessionID),
		ID: item.ID, Group: string(item.Group),
		Title: standText(item.Title, remote), Detail: standText(item.Detail, remote), Who: standText(item.Who, remote),
		Link: standText(item.Link, remote), Command: standText(item.Command, remote), Confirm: item.Confirm,
		Options: make([]StandOptionResponse, 0, len(item.Options)),
		Answer:  standText(item.Answer, remote), CreatedAt: item.CreatedAt, UpdatedAt: item.UpdatedAt, Revision: item.Revision, Unconfirmed: item.Unconfirmed,
		SourceSessionID: string(item.SourceSessionID), SourceTurnID: item.SourceTurnID,
		Category: string(item.Category), Due: item.Due,
	}
	for _, option := range item.Options {
		out.Options = append(out.Options, StandOptionResponse{Label: standText(option.Label, remote), Recommended: option.Recommended,
			OpenProject: string(option.OpenProject), OpenItem: option.OpenItem, Deck: option.Deck})
	}
	if item.Answered() {
		at := item.AnsweredAt
		out.AnsweredAt = &at
	}
	if !item.KeptAt.IsZero() {
		at := item.KeptAt
		out.KeptAt = &at
	}
	return out
}

func standAutoItemResponse(item standsvc.AutoItem, remote bool) StandAutoItemResponse {
	out := StandAutoItemResponse{
		Kind: string(item.Kind), Group: string(item.Group), ProjectID: string(item.ProjectID), ProjectName: item.ProjectName,
		SessionID: string(item.SessionID), Key: item.Key,
		Title: standText(item.Title, remote), Detail: standText(item.Detail, remote), Who: item.Who,
		Status: string(item.Status), Review: string(item.Review), ResumesAt: item.ResumesAt,
	}
	if !item.Since.IsZero() {
		since := item.Since
		out.Since = &since
	}
	if item.PR != nil {
		out.PR = &StandPRResponse{
			Number: item.PR.Number, URL: item.PR.URL, Draft: item.PR.Draft,
			CI: string(item.PR.CI), Review: string(item.PR.Review),
		}
	}
	return out
}

// StandOptionResponse is one answer button of an item.
type StandOptionResponse struct {
	Label       string `json:"label"`
	Recommended bool   `json:"recommended"`
	// OpenProject and OpenItem, when set, say the button opens that card instead of answering.
	OpenProject string `json:"openProject,omitempty"`
	OpenItem    string `json:"openItem,omitempty"`
	// Deck says the button starts the swipe deck instead of answering.
	Deck bool `json:"deck,omitempty"`
}

// StandItemResponse is one item an orchestrator put on the Stand.
type StandItemResponse struct {
	ProjectID   string                `json:"projectId"`
	ProjectName string                `json:"projectName"`
	SessionID   string                `json:"sessionId" description:"The orchestrator an answer goes to."`
	ID          string                `json:"id" description:"The orchestrator's slug, unique per project. Ids starting with \"waiting.\" are the questions of ao notify-user --waiting, one per orchestrator."`
	Group       string                `json:"group" enum:"you,others" description:"you: waits on the user. others: runs, or waits on someone else."`
	Title       string                `json:"title"`
	Detail      string                `json:"detail"`
	Who         string                `json:"who"`
	Link        string                `json:"link" description:"An http, https or ao:// address, or empty."`
	Options     []StandOptionResponse `json:"options"`
	Command     string                `json:"command" description:"Text the user can copy. AO never runs it."`
	Confirm     bool                  `json:"confirm" description:"Ask for a second step before an answer is sent."`
	Answer      string                `json:"answer" description:"What the user answered; empty while unanswered."`
	AnsweredAt  *time.Time            `json:"answeredAt,omitempty"`
	CreatedAt   time.Time             `json:"createdAt"`
	UpdatedAt   time.Time             `json:"updatedAt"`
	KeptAt      *time.Time            `json:"keptAt,omitempty" description:"When the user last said this version is still needed. Absent until then."`
	Revision    string                `json:"revision" description:"This version of the item; send it back with an answer or a dismissal."`
	Unconfirmed bool                  `json:"unconfirmed" description:"Sending the answer did not return successfully, so it may not have arrived; it is not sent again."`
	Category    string                `json:"category,omitempty" enum:"decide,test,do,later,info" description:"What the item asks of the user. Absent for an item set without one; clients then derive it."`
	Due         string                `json:"due,omitempty" description:"The day (YYYY-MM-DD) an item set aside comes back. Absent without one."`
	// Where the card is explained: the chat and turn that last wrote it.
	SourceSessionID string `json:"sourceSessionId,omitempty" description:"The session whose chat explains this version of the item. updatedAt is the time of that write."`
	SourceTurnID    string `json:"sourceTurnId,omitempty" description:"The chat turn that wrote this version; its answer explains the item. Absent for a terminal session and for items set before it was recorded."`
}

// StandPRResponse is the open pull request of a worker.
type StandPRResponse struct {
	Number int    `json:"number"`
	URL    string `json:"url"`
	Draft  bool   `json:"draft"`
	CI     string `json:"ci"`
	Review string `json:"review"`
}

// StandAutoItemResponse is one fact derived from what AO already knows.
type StandAutoItemResponse struct {
	Kind        string           `json:"kind" enum:"worker,orchestrator_input,usage_prompt,autopilot_parked,autonomous"`
	Group       string           `json:"group" enum:"you,others"`
	ProjectID   string           `json:"projectId"`
	ProjectName string           `json:"projectName"`
	SessionID   string           `json:"sessionId"`
	Key         string           `json:"key" description:"Tells two items of one kind apart."`
	Title       string           `json:"title"`
	Detail      string           `json:"detail"`
	Who         string           `json:"who"`
	Status      string           `json:"status" description:"The derived session status, for a session item."`
	Review      string           `json:"review" description:"The state of AO's reviewer: running, paused or empty."`
	PR          *StandPRResponse `json:"pr,omitempty"`
	ResumesAt   *time.Time       `json:"resumesAt,omitempty"`
	Since       *time.Time       `json:"since,omitempty"`
}

// StandResponse is the body of GET /api/v1/stand.
type StandResponse struct {
	Items []StandItemResponse     `json:"items"`
	Auto  []StandAutoItemResponse `json:"auto"`
}

// StandQuery narrows GET /api/v1/stand.
type StandQuery struct {
	ProjectID string `query:"projectId" description:"Only this project's items."`
	SessionID string `query:"sessionId" description:"Only the items of this session's project."`
}

// StandItemParams addresses one item of a project.
type StandItemParams struct {
	ProjectID string `path:"projectId"`
	ItemID    string `path:"itemId"`
}

// StandSessionItemParams addresses one item through the orchestrator setting it.
type StandSessionItemParams struct {
	SessionID string `path:"sessionId"`
	ItemID    string `path:"itemId"`
}

// SetStandItemRequest is the body of PUT /api/v1/stand/sessions/{sessionId}/items/{itemId}.
type SetStandItemRequest struct {
	Group   string                `json:"group" enum:"you,others"`
	Title   string                `json:"title"`
	Detail  string                `json:"detail,omitempty"`
	Who     string                `json:"who,omitempty"`
	Link    string                `json:"link,omitempty"`
	Options []StandOptionResponse `json:"options,omitempty"`
	Command string                `json:"command,omitempty"`
	Confirm bool                  `json:"confirm,omitempty"`
	// An item without a category is still accepted: older CLIs send none.
	Category string `json:"category,omitempty" enum:"decide,test,do,later,info"`
	Due      string `json:"due,omitempty" description:"YYYY-MM-DD, for an item of group you."`
}

// SetStandItemResponse reports what setting an item did.
type SetStandItemResponse struct {
	Outcome string            `json:"outcome" enum:"created,updated,unchanged"`
	Item    StandItemResponse `json:"item"`
}

// RemoveStandItemResponse reports whether the item existed.
type RemoveStandItemResponse struct {
	Removed bool `json:"removed"`
}

// AnswerStandItemRequest is the user's answer to an item.
type AnswerStandItemRequest struct {
	Kind   string `json:"kind" enum:"option,done,text"`
	Option int    `json:"option,omitempty" description:"Index of the picked option, for kind option."`
	Text   string `json:"text,omitempty" description:"The answer, for kind text."`
	// Attachments are pasted files sent with a text answer; the orchestrator
	// reads them as files, as it does a chat message's attachments.
	Attachments []AttachmentInput `json:"attachments,omitempty" description:"Files sent with a text answer, such as a pasted screenshot."`
	Revision    string            `json:"revision" description:"The revision of the item the user saw; a replaced item is refused."`
}

// DismissStandItemRequest is the user removing an item.
type DismissStandItemRequest struct {
	Revision string `json:"revision" description:"The revision of the item the user saw; a replaced item is refused."`
}

// DismissStandItemResponse confirms the removal.
type DismissStandItemResponse struct {
	Dismissed bool `json:"dismissed"`
}

// KeepStandItemRequest is the user saying an item is still needed.
type KeepStandItemRequest struct {
	Revision string `json:"revision" description:"The revision of the item the user saw; a replaced item is refused."`
}

// KeepStandItemResponse confirms the item counts as fresh again.
type KeepStandItemResponse struct {
	Kept bool `json:"kept"`
}

// AnswerStandItemResponse is the item as answered.
type AnswerStandItemResponse struct {
	Item StandItemResponse `json:"item"`
}
