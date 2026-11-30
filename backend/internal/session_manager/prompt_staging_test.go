package sessionmanager

import (
	"strings"
	"testing"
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
		"tell the user what to test and the URL", "after merges", "never resolve it yourself", "Workers never start servers; you do.")
	assertContains(build(sessionPromptRoleOrchestrator, true), "testing before done still happens in staging")
}
