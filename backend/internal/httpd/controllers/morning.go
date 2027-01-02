package controllers

import (
	"context"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	morningsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/morning"
	whereamisvc "github.com/aoagents/agent-orchestrator/backend/internal/service/whereami"
)

// MorningService is the controller-facing contract of the morning card's settings.
type MorningService interface {
	Settings(ctx context.Context) (morningsvc.Settings, error)
	Update(ctx context.Context, timeOfDay *string, level *int) (morningsvc.Settings, error)
}

// MorningController owns the morning card's settings: when it comes and how often.
type MorningController struct {
	Svc            MorningService
	Where          WhereWasIService
	UserClientGate func(http.Handler) http.Handler
}

// Register mounts the routes.
func (c *MorningController) Register(r chi.Router) {
	r.Get("/assistant/morning", c.userClient(c.get))
	r.Patch("/assistant/morning", c.userClient(c.update))
	r.Post("/assistant/projects/{projectId}/visit", c.userClient(c.visit))
	r.Post("/assistant/projects/{projectId}/visit/close", c.userClient(c.closeVisit))
}

func (c *MorningController) userClient(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if c.UserClientGate == nil {
			envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "MORNING_USER_CLIENT_REQUIRED",
				"The morning card settings can only be changed from the Orchestrator app", nil)
			return
		}
		c.UserClientGate(h).ServeHTTP(w, r)
	}
}

// MorningResponse is the morning card's settings.
type MorningResponse struct {
	Time  string `json:"time" description:"Local time of day as HH:MM. Empty means the morning card is off."`
	Level string `json:"level" enum:"daily,every_other_day,stopped" description:"How often it comes. The card's 'Minder hiervan' button moves this one step down; here the owner sets it back."`
}

// UpdateMorningRequest changes a setting. A field left out stays as it is.
type UpdateMorningRequest struct {
	Time  *string `json:"time,omitempty" description:"HH:MM, or empty to turn the morning card off."`
	Level *string `json:"level,omitempty" enum:"daily,every_other_day,stopped"`
}

var morningLevels = []string{"daily", "every_other_day", "stopped"}

func morningLevelName(level int) string {
	if level < 0 || level >= len(morningLevels) {
		return morningLevels[0]
	}
	return morningLevels[level]
}

func (c *MorningController) ready(w http.ResponseWriter, r *http.Request, method, path string) bool {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, method, path)
		return false
	}
	return true
}

func (c *MorningController) respond(w http.ResponseWriter, s morningsvc.Settings) {
	envelope.WriteJSON(w, http.StatusOK, MorningResponse{Time: s.Time, Level: morningLevelName(s.Level)})
}

func (c *MorningController) get(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "GET", "/api/v1/assistant/morning") {
		return
	}
	s, err := c.Svc.Settings(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	c.respond(w, s)
}

func (c *MorningController) update(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, "PATCH", "/api/v1/assistant/morning") {
		return
	}
	var req UpdateMorningRequest
	if !decodeConversationBodyLimit(w, r, &req, 4<<10) {
		return
	}
	var level *int
	if req.Level != nil {
		n := -1
		for i, name := range morningLevels {
			if name == *req.Level {
				n = i
			}
		}
		if n < 0 {
			envelope.WriteError(w, r, apierr.Invalid("MORNING_LEVEL", "The level is daily, every_other_day or stopped", nil))
			return
		}
		level = &n
	}
	s, err := c.Svc.Update(r.Context(), req.Time, level)
	if err != nil {
		if errors.Is(err, morningsvc.ErrInvalid) {
			err = apierr.Invalid("MORNING_SETTINGS", err.Error(), nil)
		}
		envelope.WriteError(w, r, err)
		return
	}
	c.respond(w, s)
}

// WhereWasIService is the controller-facing contract of "where was I".
type WhereWasIService interface {
	Visit(ctx context.Context, project domain.ProjectID, opened bool) (*whereamisvc.Line, error)
	Close(ctx context.Context, project domain.ProjectID) error
}

// VisitRequest says how the project came on screen.
type VisitRequest struct {
	Opened bool `json:"opened" description:"True when the owner opened the project (a click or a key); false when the app came back on its own. Only an opened project counts as a visit."`
}

// VisitTarget is what the line opens when it is tapped: a Stand card or a chat of the project.
type VisitTarget struct {
	Kind      string `json:"kind" enum:"card,session"`
	ProjectID string `json:"projectId"`
	ID        string `json:"id"`
}

// VisitResponse is the answer to looking at a project. The line is absent unless the
// project was left alone for three days or more and Ayo knows something to say, or the
// line was not closed yet.
type VisitResponse struct {
	Line   string       `json:"line,omitempty" description:"One short line in Dutch: how long away, the last work, the next step. Shown on screen only."`
	Days   int          `json:"days,omitempty"`
	Target *VisitTarget `json:"target,omitempty" description:"What a tap on the line opens."`
}

func (c *MorningController) visit(w http.ResponseWriter, r *http.Request) {
	if c.Where == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/assistant/projects/{projectId}/visit")
		return
	}
	var req VisitRequest
	if !decodeConversationBodyLimit(w, r, &req, 1<<10) {
		return
	}
	line, err := c.Where.Visit(r.Context(), domain.ProjectID(chi.URLParam(r, "projectId")), req.Opened)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := VisitResponse{}
	if line != nil {
		out = VisitResponse{Line: line.Text, Days: line.Days}
		if line.Target.ID != "" {
			out.Target = &VisitTarget{Kind: line.Target.Kind, ProjectID: string(line.Target.ProjectID), ID: line.Target.ID}
		}
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *MorningController) closeVisit(w http.ResponseWriter, r *http.Request) {
	if c.Where == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/assistant/projects/{projectId}/visit/close")
		return
	}
	if err := c.Where.Close(r.Context(), domain.ProjectID(chi.URLParam(r, "projectId"))); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, VisitResponse{})
}

// VisitParams addresses the project that was opened.
type VisitParams struct {
	ProjectID string `path:"projectId"`
}
