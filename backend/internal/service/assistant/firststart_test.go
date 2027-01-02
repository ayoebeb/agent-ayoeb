package assistant

import (
	"context"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func (fx *fixture) failStart(id domain.SessionID) {
	fx.store.mu.Lock()
	defer fx.store.mu.Unlock()
	rec := fx.store.sessions[id]
	rec.ProvisionState = domain.SessionProvisionFailed
	rec.ProvisionError = "a file was in use"
	fx.store.sessions[id] = rec
}

// A first start that failed (a file held by another process) must not leave the
// assistant "on" and broken: it is not running, and the next message starts a chat
// that works.
func TestAChatWhoseStartFailedIsNotRunningAndIsStartedAgain(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	id := fx.enable(t)
	fx.failStart(id)
	o, err := fx.svc.Overview(ctx)
	if err != nil || o.Running {
		t.Fatalf("running must be true only when it can take a message: %+v, %v", o, err)
	}
	out, err := fx.svc.Wake(ctx, WakeInput{Owner: true, Message: "hallo"})
	if err != nil || out != OutcomeSent {
		t.Fatalf("wake = %v, %v", out, err)
	}
	if len(fx.sessions.spawned) != 2 || len(fx.sessions.killed) != 1 || fx.sessions.killed[0] != id {
		t.Fatalf("the failed chat must be ended and a new one started: spawned=%d killed=%v", len(fx.sessions.spawned), fx.sessions.killed)
	}
	if len(fx.sessions.messages) != 1 || fx.sessions.messages[0].to == id {
		t.Fatalf("the message must go to the new chat: %+v", fx.sessions.messages)
	}
	if o, _ := fx.svc.Overview(ctx); !o.Running {
		t.Fatal("the new chat is running")
	}
}

// A message the owner sent that was refused is not counted as use; one that got
// through is.
func TestARefusedOwnerMessageIsNotCountedAsUse(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	fx.enable(t)
	fx.sessions.sendErr = apierr.Conflict("CHAT_CONTROLLER_NOT_READY", "the agent controller for this session is not running", nil)
	if _, err := fx.svc.Wake(ctx, WakeInput{Owner: true, Message: "hallo"}); err == nil {
		t.Fatal("the send must fail")
	}
	if o, _ := fx.svc.Overview(ctx); o.Use.Owner != 0 || o.Use.Automatic != 0 {
		t.Fatalf("a refused message is not use: %+v", o.Use)
	}
	fx.sessions.sendErr = nil
	if _, err := fx.svc.Wake(ctx, WakeInput{Owner: true, Message: "hallo"}); err != nil {
		t.Fatal(err)
	}
	if o, _ := fx.svc.Overview(ctx); o.Use.Owner != 1 {
		t.Fatalf("a message that got through counts: %+v", o.Use)
	}
}

// A chat whose controller is gone is brought back once, and the message is sent again.
func TestAControllerThatIsNotRunningIsBroughtBackOnce(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	rs := &restoringSessions{fakeSessions: fx.sessions}
	fx.svc.sessions = rs
	id := fx.enable(t)
	calls := 0
	fx.svc.sessions = &flakySends{restoringSessions: rs, failFirst: &calls}
	if out, err := fx.svc.Wake(ctx, WakeInput{Owner: true, Message: "hallo"}); err != nil || out != OutcomeSent {
		t.Fatalf("wake = %v, %v", out, err)
	}
	if len(rs.restored) != 1 || rs.restored[0] != id || calls != 2 {
		t.Fatalf("restored=%v sends=%d", rs.restored, calls)
	}
}

type flakySends struct {
	*restoringSessions
	failFirst *int
}

func (f *flakySends) SendWithOptions(ctx context.Context, id domain.SessionID, m string, a *ports.SpawnAttachment, o ports.MessageDeliveryOptions) error {
	*f.failFirst++
	if *f.failFirst == 1 {
		return apierr.Conflict("CHAT_CONTROLLER_NOT_READY", "the agent controller for this session is not running", nil)
	}
	return f.restoringSessions.SendWithOptions(ctx, id, m, a, o)
}

// A plain question is answered, not turned into a card.
func TestThePromptSaysAQuestionIsNotATask(t *testing.T) {
	text := buildPrompt(domain.AssistantSettings{}, nil)
	for _, want := range []string{"A question is not a task", "Make no card for it", "one short line", "ik heb geen kaart gemaakt"} {
		if !strings.Contains(text, want) {
			t.Fatalf("the prompt must say %q", want)
		}
	}
}

// A card that asks "Ja, geef door" is a choice: the daemon stores it as decide,
// whatever category the model sent.
func TestAHandoffCardIsAlwaysADecision(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	id := fx.enable(t)
	for _, category := range []domain.StandCategory{domain.StandCategoryDo, domain.StandCategoryInfo, domain.StandCategoryLater, ""} {
		item, err := fx.svc.SetCard(ctx, id, CardInput{ID: "h", Title: "t", Category: category, HandoffProject: "shop", HandoffTask: "taak"})
		if err != nil {
			t.Fatal(err)
		}
		if item.Category != domain.StandCategoryDecide {
			t.Fatalf("category %q: stored as %q, want decide", category, item.Category)
		}
	}
}
