package standalerts

import (
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/push/webpush"
)

// Target names what the phone app shows for an item, so that "the owner has it
// open" can be compared with "this item is about to be announced". kind is
// "item" for a card of the Stand, otherwise the kind of a derived item.
func Target(kind string, project domain.ProjectID, id string) string {
	if kind == "item" {
		return "item/" + string(project) + "/" + id
	}
	return "auto/" + kind + "/" + string(project) + "/" + id
}

// ViewKinds are the kinds of thing a phone can say it has open.
var ViewKinds = map[string]bool{
	"item": true, "orchestrator_input": true, "autopilot_parked": true, "usage_prompt": true, "autonomous": true, "worker": true,
}

// Phone is the phone web app's side of notifications as the HTTP routes see it:
// the general sending service, plus telling the engine which card is open.
type Phone struct {
	*webpush.Service
	engine *Engine
}

// NewPhone joins the sending service and the engine.
func NewPhone(svc *webpush.Service, engine *Engine) *Phone {
	return &Phone{Service: svc, engine: engine}
}

// SetViewing records that the phone behind endpoint has this item open, or none
// when id is empty. It reports whether the endpoint has a subscription.
func (p *Phone) SetViewing(endpoint, kind string, project domain.ProjectID, id string) bool {
	sub, ok := p.Service.Lookup(endpoint)
	if !ok {
		return false
	}
	target := ""
	if id != "" && ViewKinds[kind] && !strings.ContainsAny(string(project)+id, "\n\r") {
		target = Target(kind, project, id)
	}
	p.engine.SetViewing(sub.ID, target)
	return true
}
