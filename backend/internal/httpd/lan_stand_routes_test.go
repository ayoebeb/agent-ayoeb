package httpd

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	standsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

// TestLANStandRoutesAllowlist pins which /api/v1/stand routes the LAN listener
// answers: reading the Stand and answering one item. Setting and removing items
// stays on this computer.
func TestLANStandRoutesAllowlist(t *testing.T) {
	for _, tc := range []struct {
		method, path string
		blocked      bool
	}{
		{http.MethodGet, "/api/v1/stand", false},
		{http.MethodGet, "/api/v1/stand/", false},
		{http.MethodPost, "/api/v1/stand/projects/mer/items/merge-42/answer", false},

		{http.MethodPost, "/api/v1/stand", true},
		{http.MethodDelete, "/api/v1/stand", true},
		{http.MethodPut, "/api/v1/stand/sessions/mer-1/items/merge-42", true},
		{http.MethodDelete, "/api/v1/stand/sessions/mer-1/items/merge-42", true},
		{http.MethodGet, "/api/v1/stand/projects/mer/items/merge-42/answer", true},
		{http.MethodPost, "/api/v1/stand/projects/mer/items/merge-42", true},
		{http.MethodPost, "/api/v1/stand/projects/mer/items/merge-42/answer/x", true},
		{http.MethodPost, "/api/v1/stand/projects//items/merge-42/answer", true},
		{http.MethodPost, "/api/v1/stand/projects/../items/merge-42/answer", true},
		{http.MethodPost, "/api/v1/stand/projects/mer/items/../answer", true},
		{http.MethodPost, "/api/v1/stand/projects/mer/other/merge-42/answer", true},
	} {
		if got := IsLANControlBlockedForTest(tc.method, tc.path); got != tc.blocked {
			t.Errorf("%s %s blocked = %v, want %v", tc.method, tc.path, got, tc.blocked)
		}
	}
}

type remoteStand struct{ lists, answers int }

func (s *remoteStand) List(context.Context, standsvc.ListFilter) (standsvc.View, error) {
	s.lists++
	return standsvc.View{
		Items: []standsvc.Item{{ProjectName: "Mer", StandItem: domain.StandItem{
			ProjectID: "mer", ID: "mail", SessionID: "mer-1", Group: domain.StandGroupYou,
			Title: "Reply to owner.name@example.com", Command: "git config user.email second.owner@example.com",
			Options: []domain.StandOption{{Label: "Mail third@example.com"}},
		}}},
		Auto: []standsvc.AutoItem{{StandAutoItem: domain.StandAutoItem{
			Kind: domain.StandAutoParked, Group: domain.StandGroupYou, Key: "ev-1", Title: "Ask fourth@example.com",
		}}},
	}, nil
}

func (s *remoteStand) Set(context.Context, domain.SessionID, standsvc.SetInput) (domain.StandItem, standsvc.SetOutcome, error) {
	return domain.StandItem{}, standsvc.SetCreated, nil
}

func (s *remoteStand) Remove(context.Context, domain.SessionID, string) (bool, error) {
	return true, nil
}

func (s *remoteStand) Answer(context.Context, domain.ProjectID, string, standsvc.AnswerInput) (domain.StandItem, error) {
	s.answers++
	return domain.StandItem{ID: "mail", Title: "Reply to owner.name@example.com"}, nil
}

func TestStandRoutesAdmitOnlyAPersonsClientOnTheLAN(t *testing.T) {
	routes := []struct{ method, path, body string }{
		{http.MethodGet, "/api/v1/stand", ""},
		{http.MethodPost, "/api/v1/stand/projects/mer/items/mail/answer", `{"kind":"done"}`},
	}
	asLAN := func(r *http.Request) *http.Request {
		return r.WithContext(requestscope.WithLAN(r.Context()))
	}
	paired := func(r *http.Request) *http.Request {
		return asLAN(r).WithContext(context.WithValue(asLAN(r).Context(), lanBearerContextKey{}, true))
	}
	for _, tc := range []struct {
		name    string
		prepare func(*http.Request) *http.Request
		allowed bool
	}{
		{name: "a LAN request that is not authenticated", prepare: asLAN},
		{name: "a forged renderer Origin over the LAN", prepare: func(r *http.Request) *http.Request {
			r.Header.Set("Origin", testRendererOrigin)
			return asLAN(r)
		}},
		{name: "an agent's CLI naming its session over the LAN", prepare: func(r *http.Request) *http.Request {
			r.Header.Set(caller.Header, "s1")
			return paired(r)
		}},
		{name: "a paired phone or desktop", allowed: true, prepare: paired},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := &remoteStand{}
			router := NewRouterWithControl(config.Config{}, nil, nil, APIDeps{Stand: svc, CommandRunKey: "k"}, ControlDeps{})
			for _, route := range routes {
				req := tc.prepare(httptest.NewRequest(route.method, route.path, strings.NewReader(route.body)))
				rec := httptest.NewRecorder()
				router.ServeHTTP(rec, req)
				if tc.allowed {
					if rec.Code != http.StatusOK {
						t.Fatalf("%s %s = %d %s, want admitted", route.method, route.path, rec.Code, rec.Body)
					}
					for _, address := range []string{"owner.name@", "second.owner@", "third@", "fourth@"} {
						if strings.Contains(rec.Body.String(), address) {
							t.Fatalf("%s leaks %q: %s", route.path, address, rec.Body)
						}
					}
					continue
				}
				if rec.Code != http.StatusForbidden {
					t.Fatalf("%s %s = %d %s, want refused", route.method, route.path, rec.Code, rec.Body)
				}
			}
			if !tc.allowed && svc.lists+svc.answers != 0 {
				t.Fatalf("the service was reached: %+v", svc)
			}
		})
	}
}

// An agent on this computer may read the Stand but never answers for the owner.
func TestAgentsCannotAnswerTheStand(t *testing.T) {
	svc := &remoteStand{}
	router := NewRouterWithControl(config.Config{}, nil, nil, APIDeps{Stand: svc}, ControlDeps{})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/stand/projects/mer/items/mail/answer", strings.NewReader(`{"kind":"done"}`))
	req.Host = "127.0.0.1:3001"
	req.Header.Set(caller.Header, "mer-1")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || svc.answers != 0 || !strings.Contains(rec.Body.String(), "STAND_ANSWER_IS_THE_OWNERS") {
		t.Fatalf("status = %d answers = %d body = %s", rec.Code, svc.answers, rec.Body)
	}
}
