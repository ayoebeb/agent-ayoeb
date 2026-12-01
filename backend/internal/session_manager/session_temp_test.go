package sessionmanager

import (
	"errors"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type fakeSessionTemp struct {
	root string
	err  error
}

func (f *fakeSessionTemp) Ensure(session string) (string, error) {
	return filepath.Join(f.root, session), f.err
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
