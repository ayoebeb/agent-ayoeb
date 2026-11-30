package sessionmanager

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestBuildSystemPrompt_StagingRules(t *testing.T) {
	project := promptProject{ID: "mer", Name: "Mercury", Repo: "https://github.com/acme/mercury"}
	build := func(role sessionPromptRole, mayStart bool) string {
		p := project
		p.WorkersMayStartServers = mayStart
		return buildSystemPromptText(systemPromptConfig{Role: role, Project: p, OrchestratorSessionID: "mer-1"})
	}
	assertContains := func(prompt string, wants ...string) {
		t.Helper()
		for _, want := range wants {
			if !strings.Contains(prompt, want) {
				t.Errorf("prompt missing %q", want)
			}
		}
	}

	worker := build(sessionPromptRoleWorker, false)
	assertContains(worker, "## Dev Servers And Testing", "Never start a dev server", "`ao preview start`", "`ao preview <file or url>`", "report it done and ask for testing", "`ao staging sync`")
	if strings.Contains(worker, "## Staging\n") || strings.Contains(worker, "Start long-running dev servers through") {
		t.Error("a worker must not be told to run staging or servers itself")
	}

	relaxed := build(sessionPromptRoleWorker, true)
	assertContains(relaxed, "Start long-running dev servers through `ao preview`")
	if strings.Contains(relaxed, "Never start a dev server") {
		t.Error("the project allows workers to start servers")
	}

	orchestrator := build(sessionPromptRoleOrchestrator, false)
	assertContains(orchestrator, "## Staging", "ao staging sync --worker <session-id>", "ao staging start [config]",
		"tell the user what to test and the URL", "after merges", "never resolve it yourself", "Workers never start servers; you do.", "Only you can run `ao staging sync`", "`ao staging status` works anywhere")
	assertContains(build(sessionPromptRoleOrchestrator, true), "testing before done still happens in staging")
}

func TestSpawn_WorkspaceOrchestratorKeepsItsStagingCheckout(t *testing.T) {
	for kind, want := range map[domain.SessionKind]string{domain.KindOrchestrator: "ao/staging", domain.KindWorker: ""} {
		st := newFakeStore()
		st.projects["mer"] = domain.ProjectRecord{ID: "mer", Path: filepath.Join(string(filepath.Separator), "repo", "mer"), Kind: domain.ProjectKindWorkspace, Config: testRoleAgents()}
		ws := &fakeWorkspace{path: filepath.Join(string(filepath.Separator), "managed", string(kind))}
		m := New(Deps{
			Runtime: &fakeRuntime{}, Agents: fakeAgents{}, Workspace: ws, Store: st,
			Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: st},
			LookPath: func(string) (string, error) { return "/bin/true", nil },
		})
		if _, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: kind}); err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		if got := ws.lastProjectCfg.KeptBranch; got != want {
			t.Errorf("%s kept branch = %q, want %q", kind, got, want)
		}
	}
}
