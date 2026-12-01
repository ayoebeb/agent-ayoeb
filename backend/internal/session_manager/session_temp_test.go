package sessionmanager

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type fakeSessionTemp struct {
	root      string
	discarded []string
	confirmed []string
	err       error
}

func (f *fakeSessionTemp) ConfirmStopped(session string) error {
	f.confirmed = append(f.confirmed, session)
	return nil
}

func (f *fakeSessionTemp) Ensure(session string) (string, error) {
	return filepath.Join(f.root, session), f.err
}

func (f *fakeSessionTemp) Discard(_ context.Context, session string) error {
	f.discarded = append(f.discarded, session)
	return f.err
}

func TestSessionTempEnvIsForWorkersOnly(t *testing.T) {
	m, st, _, _ := newManager()
	temp := &fakeSessionTemp{root: "/data/temp"}
	m.sessionTemp = temp
	worker := mkLive("mer-1")
	worker.Kind = domain.KindWorker
	orchestrator := mkLive("mer-2")
	orchestrator.Kind = domain.KindOrchestrator
	st.sessions["mer-1"] = worker
	st.sessions["mer-2"] = orchestrator

	env := m.runtimeEnv("mer-1", "mer", "", map[string]string{"TEMP": "/project/temp"})
	want := filepath.Join("/data/temp", "mer-1")
	if env["TMP"] != want || env["GOTMPDIR"] != want {
		t.Fatalf("TMP = %q, GOTMPDIR = %q, want %q", env["TMP"], env["GOTMPDIR"], want)
	}
	if env["TEMP"] != "/project/temp" {
		t.Fatalf("the project's TEMP was replaced: %q", env["TEMP"])
	}
	if _, set := env["GOCACHE"]; set {
		t.Fatal("GOCACHE must stay shared")
	}
	if other := m.runtimeEnv("mer-2", "mer", "", nil); other["GOTMPDIR"] != "" {
		t.Fatalf("orchestrator got a session temp: %q", other["GOTMPDIR"])
	}
	temp.err = errors.New("disk broken")
	if broken := m.runtimeEnv("mer-1", "mer", "", nil); broken["GOTMPDIR"] != "" {
		t.Fatalf("unusable temp folder still handed out: %q", broken["GOTMPDIR"])
	}
}

func TestKillDiscardsTheSessionTemp(t *testing.T) {
	m, st, _, _ := newManager()
	temp := &fakeSessionTemp{}
	m.sessionTemp = temp
	st.sessions["mer-1"] = mkLive("mer-1")

	if _, err := m.Kill(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(temp.discarded, "mer-1") {
		t.Fatalf("discarded = %v", temp.discarded)
	}
}

// Only a stop the runtime or the provider confirmed lets the folder go: the
// confirmation is recorded, and Discard does not remove a folder without it.
func TestKillRecordsAConfirmedStopOfATerminalSession(t *testing.T) {
	m, st, _, _ := newManager()
	temp := &fakeSessionTemp{}
	m.sessionTemp = temp
	st.sessions["mer-1"] = mkLive("mer-1")

	if _, err := m.Kill(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(temp.confirmed, []string{"mer-1"}) {
		t.Fatalf("confirmed = %v", temp.confirmed)
	}
}

func TestKillRecordsAConfirmedStopOfAChatSession(t *testing.T) {
	m, st, _, _ := newManager()
	temp := &fakeSessionTemp{}
	m.sessionTemp = temp
	m.chat = &recordingLauncher{}
	rec := mkLive("mer-1")
	rec.Mode = domain.SessionModeChat
	rec.Metadata.RuntimeHandleID = ""
	st.sessions["mer-1"] = rec

	if _, err := m.Kill(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(temp.confirmed, []string{"mer-1"}) {
		t.Fatalf("confirmed = %v", temp.confirmed)
	}
}

// Kill still ends the session when the provider cannot confirm the chat
// stopped, but the folder is not marked as safe to remove.
func TestKillDoesNotConfirmAChatStopThatFailed(t *testing.T) {
	m, st, _, _ := newManager()
	temp := &fakeSessionTemp{}
	m.sessionTemp = temp
	m.chat = &recordingLauncher{stopErr: errors.New("provider still running")}
	rec := mkLive("mer-1")
	rec.Mode = domain.SessionModeChat
	rec.Metadata.RuntimeHandleID = ""
	st.sessions["mer-1"] = rec

	if _, err := m.Kill(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(temp.confirmed) != 0 {
		t.Fatalf("confirmed an unconfirmed stop: %v", temp.confirmed)
	}
}

func TestKillDoesNotConfirmASessionWithNothingToStop(t *testing.T) {
	m, st, _, _ := newManager()
	temp := &fakeSessionTemp{}
	m.sessionTemp = temp
	rec := mkLive("mer-1")
	rec.Metadata.RuntimeHandleID = ""
	st.sessions["mer-1"] = rec

	if _, err := m.Kill(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}
	if len(temp.confirmed) != 0 {
		t.Fatalf("confirmed = %v", temp.confirmed)
	}
}

func TestKillKeepsTheSessionTempWhenTheAgentWillNotStop(t *testing.T) {
	m, st, rt, _ := newManager()
	temp := &fakeSessionTemp{}
	m.sessionTemp = temp
	st.sessions["mer-1"] = mkLive("mer-1")
	rt.destroyErr = errors.New("still running")

	if _, err := m.Kill(ctx, "mer-1"); err == nil {
		t.Fatal("want an error")
	}
	if len(temp.discarded) != 0 {
		t.Fatalf("discarded a live session's temp: %v", temp.discarded)
	}
}

func TestCleanupRetriesEndedSessionsTempOnly(t *testing.T) {
	m, st, _, _ := newManager()
	temp := &fakeSessionTemp{err: errors.New("in use")}
	m.sessionTemp = temp
	ended := mkLive("mer-1")
	ended.IsTerminated = true
	st.sessions["mer-1"] = ended
	st.sessions["mer-2"] = mkLive("mer-2")

	if _, err := m.Cleanup(ctx, ""); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(temp.discarded, []string{"mer-1"}) {
		t.Fatalf("discarded = %v", temp.discarded)
	}
}
