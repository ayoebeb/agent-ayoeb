package controllers

import (
	"context"
	"encoding/base64"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	assistantsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/assistant"
)

// AssistantService is the controller-facing contract of the personal assistant.
type AssistantService interface {
	Overview(ctx context.Context) (assistantsvc.Overview, error)
	Update(ctx context.Context, in assistantsvc.UpdateInput) (assistantsvc.Overview, error)
	CorrectNote(ctx context.Context, id, text string) error
	ForgetNote(ctx context.Context, id string) error
	Forget(ctx context.Context) error
	Capture(ctx context.Context, in assistantsvc.CaptureInput) (assistantsvc.CaptureResult, error)

	Context(ctx context.Context, caller domain.SessionID) (assistantsvc.Snapshot, error)
	Read(ctx context.Context, caller domain.SessionID, path string) (assistantsvc.ReadResult, error)
	SetCard(ctx context.Context, caller domain.SessionID, in assistantsvc.CardInput) (domain.StandItem, error)
	RemoveCard(ctx context.Context, caller domain.SessionID, id string) (bool, error)
	Remember(ctx context.Context, caller domain.SessionID, text, source string) (domain.AssistantNote, error)
}

// AssistantController owns the assistant's routes. The owner reads and changes
// the settings (from the desktop or a paired phone, through the same user-client
// gate as the Stand). The assistant's own chat reads and writes through the
// session routes, which the LAN listener never serves.
type AssistantController struct {
	Svc            AssistantService
	UserClientGate func(http.Handler) http.Handler
}

// Register mounts the routes.
func (c *AssistantController) Register(r chi.Router) {
	r.Get("/assistant", c.userClient(c.get))
	r.Put("/assistant", c.userClient(c.update))
	r.Post("/assistant/capture", c.userClient(c.capture))
	r.Delete("/assistant/notes", c.userClient(c.forgetAll))
	r.Patch("/assistant/notes/{noteId}", c.userClient(c.correctNote))
	r.Delete("/assistant/notes/{noteId}", c.userClient(c.forgetNote))

	r.Get("/assistant-sessions/{sessionId}/context", c.context)
	r.Get("/assistant-sessions/{sessionId}/read", c.read)
	r.Put("/assistant-sessions/{sessionId}/cards/{cardId}", c.setCard)
	r.Delete("/assistant-sessions/{sessionId}/cards/{cardId}", c.removeCard)
	r.Post("/assistant-sessions/{sessionId}/notes", c.remember)
}

func (c *AssistantController) userClient(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if c.UserClientGate == nil {
			envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "ASSISTANT_USER_CLIENT_REQUIRED",
				"The assistant's settings can only be read and changed from the Orchestrator app", nil)
			return
		}
		c.UserClientGate(h).ServeHTTP(w, r)
	}
}

// AssistantNoteResponse is one line the assistant remembers.
type AssistantNoteResponse struct {
	ID        string    `json:"id"`
	Text      string    `json:"text"`
	Source    string    `json:"source,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

// AssistantUseResponse is the model use of the local day.
type AssistantUseResponse struct {
	Day       string `json:"day" description:"Local calendar day, YYYY-MM-DD."`
	Automatic int    `json:"automatic" description:"Runs started by an event or the schedule. These count against the cap."`
	Owner     int    `json:"owner" description:"Runs the owner asked for. Never capped."`
	Cap       int    `json:"cap"`
	NearLimit bool   `json:"nearLimit" description:"The plan's usage limit is nearly reached: only urgent runs go on."`
}

// AssistantResponse is the assistant's switch, settings, use and memory.
type AssistantResponse struct {
	Enabled      bool                    `json:"enabled"`
	Running      bool                    `json:"running"`
	SessionID    string                  `json:"sessionId,omitempty"`
	MemoryFolder string                  `json:"memoryFolder"`
	Model        string                  `json:"model"`
	Effort       string                  `json:"effort"`
	DailyRunCap  int                     `json:"dailyRunCap"`
	Use          AssistantUseResponse    `json:"use"`
	Notes        []AssistantNoteResponse `json:"notes"`
}

// UpdateAssistantRequest changes the settings. A field left out stays as it is.
type UpdateAssistantRequest struct {
	Enabled      *bool   `json:"enabled,omitempty"`
	MemoryFolder *string `json:"memoryFolder,omitempty"`
	Model        *string `json:"model,omitempty"`
	Effort       *string `json:"effort,omitempty"`
	DailyRunCap  *int    `json:"dailyRunCap,omitempty"`
}

// AssistantCaptureRequest is one thing the owner hands over: a line, a photo or both.
type AssistantCaptureRequest struct {
	ID          string            `json:"id" description:"Chosen by the client. Sending the same id again never reaches the assistant twice."`
	Source      string            `json:"source" enum:"phone,desktop"`
	Text        string            `json:"text,omitempty"`
	Attachments []AttachmentInput `json:"attachments,omitempty" description:"Photos sent with the line."`
}

// AssistantCaptureResponse says whether the assistant had this capture already.
type AssistantCaptureResponse struct {
	Repeated bool `json:"repeated"`
}

func (c *AssistantController) capture(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/assistant/capture")
		return
	}
	var req AssistantCaptureRequest
	if !decodeConversationBodyLimit(w, r, &req, maxSpawnBodyBytes) {
		return
	}
	attachments, attachErr := decodeSpawnAttachments(req.Attachments)
	if attachErr != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", attachErr.code, attachErr.message, nil)
		return
	}
	res, err := c.Svc.Capture(r.Context(), assistantsvc.CaptureInput{ID: req.ID, Source: req.Source, Text: req.Text, Attachments: attachments})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, AssistantCaptureResponse{Repeated: res.Repeated})
}

// AssistantNoteParams addresses one remembered line.
type AssistantNoteParams struct {
	NoteID string `path:"noteId"`
}

// CorrectAssistantNoteRequest is the corrected text of a remembered line.
type CorrectAssistantNoteRequest struct {
	Text string `json:"text"`
}

// AssistantSessionParams addresses the assistant's chat.
type AssistantSessionParams struct {
	SessionID string `path:"sessionId"`
}

// AssistantCardParams addresses one of the assistant's cards.
type AssistantCardParams struct {
	SessionID string `path:"sessionId"`
	CardID    string `path:"cardId"`
}

// SetAssistantCardRequest is a card the assistant asks for.
type SetAssistantCardRequest struct {
	Title          string   `json:"title"`
	Detail         string   `json:"detail,omitempty"`
	Category       string   `json:"category,omitempty" enum:"decide,test,do,later,info"`
	Group          string   `json:"group,omitempty" enum:"you,others"`
	Due            string   `json:"due,omitempty"`
	Options        []string `json:"options,omitempty"`
	HandoffProject string   `json:"handoffProject,omitempty" description:"Send a task to this project's orchestrator once the owner answers yes. Needs handoffTask."`
	HandoffTask    string   `json:"handoffTask,omitempty"`
}

// AddAssistantNoteRequest is one line to remember.
type AddAssistantNoteRequest struct {
	Text   string `json:"text"`
	Source string `json:"source,omitempty"`
}

// AssistantContextProject is a project.
type AssistantContextProject struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// AssistantContextSession is an open session and its state.
type AssistantContextSession struct {
	ID      string `json:"id"`
	Project string `json:"project,omitempty"`
	Kind    string `json:"kind"`
	Name    string `json:"name,omitempty"`
	State   string `json:"state"`
}

// AssistantContextCard is a Stand card of any project.
type AssistantContextCard struct {
	Project     string `json:"project"`
	ProjectName string `json:"projectName"`
	ID          string `json:"id"`
	Title       string `json:"title"`
	Group       string `json:"group"`
	Category    string `json:"category,omitempty"`
	Answered    bool   `json:"answered"`
	AgeDays     int    `json:"ageDays"`
}

// AssistantContextResponse is everything the assistant may read about the state
// of all projects.
type AssistantContextResponse struct {
	MemoryFolder string                    `json:"memoryFolder,omitempty"`
	Projects     []AssistantContextProject `json:"projects"`
	Sessions     []AssistantContextSession `json:"sessions"`
	Cards        []AssistantContextCard    `json:"cards"`
	Decisions    []string                  `json:"decisions"`
	Notes        []string                  `json:"notes"`
}

func assistantResponse(o assistantsvc.Overview) AssistantResponse {
	out := AssistantResponse{
		Enabled: o.Settings.Enabled, Running: o.Running, SessionID: string(o.Settings.SessionID),
		MemoryFolder: o.Settings.MemoryFolder, Model: o.Settings.Model, Effort: o.Settings.Effort,
		DailyRunCap: o.Settings.DailyRunCap,
		Use: AssistantUseResponse{
			Day: o.Use.Day, Automatic: o.Use.Automatic, Owner: o.Use.Owner, Cap: o.Use.Cap, NearLimit: o.Use.NearLimit,
		},
		Notes: make([]AssistantNoteResponse, 0, len(o.Notes)),
	}
	for _, n := range o.Notes {
		out.Notes = append(out.Notes, assistantNoteResponse(n))
	}
	return out
}

func assistantNoteResponse(n domain.AssistantNote) AssistantNoteResponse {
	return AssistantNoteResponse{ID: n.ID, Text: n.Text, Source: n.Source, CreatedAt: n.CreatedAt}
}

func (c *AssistantController) get(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/assistant")
		return
	}
	o, err := c.Svc.Overview(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, assistantResponse(o))
}

func (c *AssistantController) update(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/assistant")
		return
	}
	var req UpdateAssistantRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	o, err := c.Svc.Update(r.Context(), assistantsvc.UpdateInput{
		Enabled: req.Enabled, MemoryFolder: req.MemoryFolder, Model: req.Model, Effort: req.Effort, DailyRunCap: req.DailyRunCap,
	})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, assistantResponse(o))
}

func (c *AssistantController) forgetAll(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/assistant/notes")
		return
	}
	if err := c.Svc.Forget(r.Context()); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	c.get(w, r)
}

func (c *AssistantController) correctNote(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/assistant/notes/{noteId}")
		return
	}
	var req CorrectAssistantNoteRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if err := c.Svc.CorrectNote(r.Context(), chi.URLParam(r, "noteId"), req.Text); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	c.get(w, r)
}

func (c *AssistantController) forgetNote(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/assistant/notes/{noteId}")
		return
	}
	if err := c.Svc.ForgetNote(r.Context(), chi.URLParam(r, "noteId")); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	c.get(w, r)
}

func (c *AssistantController) context(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/assistant-sessions/{sessionId}/context")
		return
	}
	snap, err := c.Svc.Context(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := AssistantContextResponse{
		MemoryFolder: snap.MemoryFolder,
		Projects:     make([]AssistantContextProject, 0, len(snap.Projects)),
		Sessions:     make([]AssistantContextSession, 0, len(snap.Sessions)),
		Cards:        make([]AssistantContextCard, 0, len(snap.Cards)),
		Decisions:    append([]string{}, snap.Decisions...),
		Notes:        append([]string{}, snap.Notes...),
	}
	for _, p := range snap.Projects {
		out.Projects = append(out.Projects, AssistantContextProject{ID: p.ID, Name: p.Name})
	}
	for _, s := range snap.Sessions {
		out.Sessions = append(out.Sessions, AssistantContextSession{ID: s.ID, Project: s.Project, Kind: s.Kind, Name: s.Name, State: s.State})
	}
	for _, card := range snap.Cards {
		out.Cards = append(out.Cards, AssistantContextCard{
			Project: card.Project, ProjectName: card.ProjectName, ID: card.ID, Title: card.Title, Group: card.Group,
			Category: card.Category, Answered: card.Answered, AgeDays: card.AgeDays,
		})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *AssistantController) setCard(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/assistant-sessions/{sessionId}/cards/{cardId}")
		return
	}
	var req SetAssistantCardRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	item, err := c.Svc.SetCard(r.Context(), sessionID(r), assistantsvc.CardInput{
		ID: chi.URLParam(r, "cardId"), Title: req.Title, Detail: req.Detail,
		Category: domain.StandCategory(req.Category), Group: domain.StandGroup(req.Group), Due: req.Due,
		Options: req.Options, HandoffProject: domain.ProjectID(req.HandoffProject), HandoffTask: req.HandoffTask,
	})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SetStandItemResponse{Outcome: "updated", Item: standItemResponse(item, "", false)})
}

func (c *AssistantController) removeCard(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/assistant-sessions/{sessionId}/cards/{cardId}")
		return
	}
	removed, err := c.Svc.RemoveCard(r.Context(), sessionID(r), chi.URLParam(r, "cardId"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, RemoveStandItemResponse{Removed: removed})
}

func (c *AssistantController) remember(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/assistant-sessions/{sessionId}/notes")
		return
	}
	var req AddAssistantNoteRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	n, err := c.Svc.Remember(r.Context(), sessionID(r), req.Text, req.Source)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, assistantNoteResponse(n))
}

// AssistantReadParams addresses one read: a file or a folder inside the memory
// folder or the assistant's own folder.
type AssistantReadParams struct {
	SessionID string `path:"sessionId"`
	Path      string `query:"path" description:"A file or folder in the memory folder or the assistant's own folder. A relative path starts in the memory folder."`
}

// AssistantReadResponse is a file's text, or a folder's entries one per line.
// A photo comes with its type and its bytes (base64) so the assistant can look at it.
type AssistantReadResponse struct {
	Text     string `json:"text"`
	MIMEType string `json:"mimeType,omitempty" description:"Set when the file is a photo."`
	Data     string `json:"data,omitempty" description:"The photo's bytes, base64."`
}

func (c *AssistantController) read(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/assistant-sessions/{sessionId}/read")
		return
	}
	res, err := c.Svc.Read(r.Context(), sessionID(r), r.URL.Query().Get("path"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := AssistantReadResponse{Text: res.Text, MIMEType: res.MIMEType}
	if len(res.Data) > 0 {
		out.Data = base64.StdEncoding.EncodeToString(res.Data)
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}
