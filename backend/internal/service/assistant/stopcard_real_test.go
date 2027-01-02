package assistant

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	standsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// stopStand wraps the real Stand service so a test can make the stop card fail or hang.
type stopStand struct {
	*standsvc.Service
	failWith error
	hang     bool
}

func (s stopStand) SetNotice(ctx context.Context, in standsvc.SetInput) (domain.StandItem, error) {
	if s.hang {
		<-ctx.Done()
		return domain.StandItem{}, ctx.Err()
	}
	if s.failWith != nil {
		return domain.StandItem{}, s.failWith
	}
	return s.Service.SetNotice(ctx, in)
}

func newRealStandFixture(t *testing.T, wrap func(*standsvc.Service) stopStand) (*fixture, *standsvc.Service) {
	t.Helper()
	realStand := standsvc.New(standsvc.Deps{Store: sqlitetest.MustOpen(t)})
	store := newFakeStore()
	fx := &fixture{store: store, sessions: &fakeSessions{store: store}, stand: &fakeStand{}, limits: &fakeLimits{},
		now: time.Date(2027, 1, 5, 10, 0, 0, 0, time.Local)}
	fx.svc = New(Deps{Store: store, Sessions: fx.sessions, Stand: wrap(realStand), Limits: fx.limits, Clock: func() time.Time { return fx.now }})
	realStand.SetAssistant(fx.svc)
	return fx, realStand
}

// The card that says why the assistant was turned off must reach the real Stand,
// which takes the assistant's session as its owner and would refuse it once the
// assistant's cached id is cleared.
func TestTheStopCardReachesTheRealStandAfterTheChatEnded(t *testing.T) {
	fx, realStand := newRealStandFixture(t, func(s *standsvc.Service) stopStand { return stopStand{Service: s} })
	ctx := context.Background()
	id := fx.enable(t)
	fx.svc.ToolsetReport(ctx, id, []string{"mcp__ao__assistant_context", "Bash"}, []string{ServerName})
	if fx.svc.settingsEnabled(t) {
		t.Fatal("the assistant must be switched off")
	}
	view, err := realStand.List(ctx, standsvc.ListFilter{})
	if err != nil {
		t.Fatal(err)
	}
	var found bool
	for _, it := range view.Items {
		if it.ID == "assistant-stopped" {
			found = strings.Contains(it.Detail, "Bash") && it.Category == domain.StandCategoryInfo && len(it.Options) == 0
		}
	}
	if !found {
		t.Fatalf("the owner must see why it was turned off: %+v", view.Items)
	}
	if len(fx.sessions.killed) != 1 {
		t.Fatal("the chat must be ended")
	}
}

// Whatever happens to the card, the assistant is switched off and its chat ended.
func TestASwitchOffNeverWaitsOnTheStopCard(t *testing.T) {
	old := stopCardTimeout
	stopCardTimeout = 50 * time.Millisecond
	defer func() { stopCardTimeout = old }()
	for name, wrap := range map[string]func(*standsvc.Service) stopStand{
		"card fails": func(s *standsvc.Service) stopStand { return stopStand{Service: s, failWith: errors.New("stand down")} },
		"card hangs": func(s *standsvc.Service) stopStand { return stopStand{Service: s, hang: true} },
	} {
		t.Run(name, func(t *testing.T) {
			fx, _ := newRealStandFixture(t, wrap)
			ctx := context.Background()
			id := fx.enable(t)
			done := make(chan struct{})
			go func() {
				fx.svc.ToolsetReport(ctx, id, []string{"Bash"}, nil)
				close(done)
			}()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("the switch-off hung on the stop card")
			}
			if fx.svc.settingsEnabled(t) || len(fx.sessions.killed) != 1 {
				t.Fatalf("it must be off and ended anyway: enabled=%v killed=%v", fx.svc.settingsEnabled(t), fx.sessions.killed)
			}
		})
	}
}

// The fake Stand refuses a session that is not the cached assistant, as the real one
// does, so a card written after the cache was cleared fails in every test.
func TestTheFakeStandRefusesACardFromAnUnknownSession(t *testing.T) {
	fx := newFixture(t)
	if _, _, err := fx.stand.Set(context.Background(), "nobody", standsvc.SetInput{ID: "x", Title: "x"}); err == nil {
		t.Fatal("an unknown session must be refused")
	}
}
