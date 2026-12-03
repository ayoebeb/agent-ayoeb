package sessionmanager

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type strictWorkspace struct {
	*fakeWorkspace
	removed []string
	err     error
}

func (w *strictWorkspace) RemoveClean(_ context.Context, info ports.WorkspaceInfo) error {
	if w.err == nil || errors.Is(w.err, ports.ErrWorkspaceDeferred) {
		w.removed = append(w.removed, info.Path)
	}
	return w.err
}

// A disk cleanup takes an ended session's workspace only through the strict
// teardown, and only while every check says yes.
func TestRemoveEndedWorkspaceUsesTheStrictTeardownAfterItsChecks(t *testing.T) {
	_, st, rt, ws := newManager()
	strict := &strictWorkspace{fakeWorkspace: ws}
	m := New(Deps{Runtime: rt, Agents: fakeAgents{}, Workspace: strict, Store: st, Messenger: &fakeMessenger{},
		Lifecycle: &fakeLCM{store: st}, LookPath: func(string) (string, error) { return "/bin/true", nil }})
	seedTerminal(st, "mer-1", domain.SessionMetadata{WorkspacePath: "/ws/mer-1"})
	var asked []string
	check := func(name string, answer error) func(context.Context) error {
		return func(context.Context) error {
			asked = append(asked, name)
			return answer
		}
	}
	yes := func() (func(context.Context) error, func(context.Context) error) {
		asked = nil
		return check("verify", nil), check("terminal", nil)
	}
	kept := func(what string, err error) {
		t.Helper()
		if err == nil || len(strict.removed) != 0 || ws.destroyed != 0 {
			t.Fatalf("%s: error %v, removed %v, destroyed %d", what, err, strict.removed, ws.destroyed)
		}
	}

	verify, terminal := yes()
	kept("first check", m.RemoveEndedWorkspace(ctx, "mer-1", check("verify", errors.New("dirty")), terminal))
	kept("a terminal", m.RemoveEndedWorkspace(ctx, "mer-1", verify, check("terminal", errors.New("a terminal is open"))))
	calls := 0
	kept("last check", m.RemoveEndedWorkspace(ctx, "mer-1", func(context.Context) error {
		if calls++; calls == 2 {
			return errors.New("changed meanwhile")
		}
		return nil
	}, terminal))

	strict.err = ports.ErrWorkspaceDirty
	verify, terminal = yes()
	kept("adapter refusal", m.RemoveEndedWorkspace(ctx, "mer-1", verify, terminal))
	strict.err = nil

	verify, terminal = yes()
	if err := m.RemoveEndedWorkspace(ctx, "mer-1", verify, terminal); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(asked, []string{"verify", "terminal", "verify"}) || !slices.Equal(strict.removed, []string{"/ws/mer-1"}) || ws.destroyed != 0 {
		t.Fatalf("asked %v, removed %v, destroyed %d", asked, strict.removed, ws.destroyed)
	}
	if facts, ok := cleanupFacts(t, st, "mer-1"); !ok || facts.WorkspaceDisposition != domain.DispositionRemoved {
		t.Fatalf("facts = %+v (found %v)", facts, ok)
	}

	// A session that has not ended is never touched.
	strict.removed = nil
	record := st.sessions["mer-1"]
	record.IsTerminated = false
	st.sessions["mer-1"] = record
	verify, terminal = yes()
	kept("open session", m.RemoveEndedWorkspace(ctx, "mer-1", verify, terminal))
	if len(asked) != 0 {
		t.Fatalf("checked an open session: %v", asked)
	}

	// An adapter without the strict teardown keeps everything.
	plain, st2, _, ws2 := newManager()
	seedTerminal(st2, "mer-1", domain.SessionMetadata{WorkspacePath: "/ws/mer-1"})
	if err := plain.RemoveEndedWorkspace(ctx, "mer-1", verify, terminal); err == nil || ws2.destroyed != 0 {
		t.Fatalf("error %v, destroyed %d", err, ws2.destroyed)
	}
}
