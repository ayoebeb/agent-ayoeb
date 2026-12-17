package review

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func writeTestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func codexLoginFixture(t *testing.T) string {
	t.Helper()
	if err := os.Symlink(t.TempDir(), filepath.Join(t.TempDir(), "probe")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	base := t.TempDir()
	writeTestFile(t, filepath.Join(base, "auth.json"), "token-1")
	writeTestFile(t, filepath.Join(base, "config.toml"), "model = \"x\"")
	writeTestFile(t, filepath.Join(base, "state_5.sqlite"), "state")
	writeTestFile(t, filepath.Join(base, "session_index.jsonl"), "index")
	writeTestFile(t, filepath.Join(base, "history.jsonl"), "history")
	writeTestFile(t, filepath.Join(base, "sessions", "2026", "12", "17", "own.jsonl"), "owner chat")
	return base
}

func TestPrepareCodexReviewerHomeSharesLoginNotThreads(t *testing.T) {
	base := codexLoginFixture(t)
	dataDir := t.TempDir()
	home, err := prepareCodexReviewerHome(dataDir, base)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"auth.json", "config.toml"} {
		if dest, err := os.Readlink(filepath.Join(home, name)); err != nil || dest != filepath.Join(base, name) {
			t.Errorf("%s: link to %q, %v; want a link to the login's file", name, dest, err)
		}
	}
	for _, name := range []string{"state_5.sqlite", "session_index.jsonl", "history.jsonl"} {
		if _, err := os.Lstat(filepath.Join(home, name)); !os.IsNotExist(err) {
			t.Errorf("%s must not exist in the reviewer home: %v", name, err)
		}
	}
	writeTestFile(t, filepath.Join(home, "sessions", "review.jsonl"), "review")
	if _, err := os.Stat(filepath.Join(base, "sessions", "review.jsonl")); !os.IsNotExist(err) {
		t.Fatalf("review thread reached the login's sessions: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "codex-reviewer", "sessions", "review.jsonl")); err != nil {
		t.Fatalf("review thread is not under the data dir: %v", err)
	}

	// A refresh through the reviewer home must land in the one real auth.json.
	writeTestFile(t, filepath.Join(home, "auth.json"), "token-2")
	if got, _ := os.ReadFile(filepath.Join(base, "auth.json")); string(got) != "token-2" {
		t.Fatalf("login auth.json = %q, want the refreshed token", got)
	}

	again, err := prepareCodexReviewerHome(dataDir, base)
	if err != nil || again != home {
		t.Fatalf("second launch: %q, %v; want %q", again, err, home)
	}
}

func TestPrepareCodexReviewerHomePerLoginSharesThreads(t *testing.T) {
	dataDir := t.TempDir()
	first, err := prepareCodexReviewerHome(dataDir, codexLoginFixture(t))
	if err != nil {
		t.Fatal(err)
	}
	second, err := prepareCodexReviewerHome(dataDir, codexLoginFixture(t))
	if err != nil {
		t.Fatal(err)
	}
	if first == second {
		t.Fatal("two logins got the same reviewer home")
	}
	writeTestFile(t, filepath.Join(first, "sessions", "thread.jsonl"), "review")
	if _, err := os.Stat(filepath.Join(second, "sessions", "thread.jsonl")); err != nil {
		t.Fatalf("thread is not resumable under the other login: %v", err)
	}
}

func TestPrepareCodexReviewerHomeAdoptsExistingThread(t *testing.T) {
	base := codexLoginFixture(t)
	id := "019a0000-0000-7000-8000-000000000001"
	rel := filepath.Join("2026", "12", "01", "rollout-2026-12-01T10-00-00-"+id+".jsonl")
	writeTestFile(t, filepath.Join(base, "sessions", rel), "before")
	dataDir := t.TempDir()
	home, err := prepareCodexReviewerHome(dataDir, base, id)
	if err != nil {
		t.Fatal(err)
	}
	adopted := filepath.Join(home, "sessions", rel)
	if got, err := os.ReadFile(adopted); err != nil || string(got) != "before" {
		t.Fatalf("adopted rollout = %q, %v", got, err)
	}

	// Later launches keep what the reviewer has written since.
	writeTestFile(t, adopted, "before+after")
	if _, err := prepareCodexReviewerHome(dataDir, base, id); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(adopted); string(got) != "before+after" {
		t.Fatalf("adopted rollout was overwritten: %q", got)
	}
	if got, _ := os.ReadFile(filepath.Join(base, "sessions", rel)); string(got) != "before" {
		t.Fatalf("original rollout changed: %q", got)
	}
}

func TestIsolateCodexReviewerEnv(t *testing.T) {
	base := codexLoginFixture(t)
	t.Setenv("CODEX_HOME", base)
	l := &agentLauncher{dataDir: t.TempDir()}

	env := map[string]string{}
	l.isolateCodexReviewer(LaunchSpec{Harness: domain.ReviewerCodex}, env)
	if env["CODEX_HOME"] == "" || env["CODEX_HOME"] == base || env["CODEX_SQLITE_HOME"] != env["CODEX_HOME"] {
		t.Fatalf("device login: env = %v", env)
	}

	account := codexLoginFixture(t)
	env = map[string]string{"CODEX_HOME": account}
	l.isolateCodexReviewer(LaunchSpec{Harness: domain.ReviewerCodex}, env)
	if dest, err := os.Readlink(filepath.Join(env["CODEX_HOME"], "auth.json")); err != nil || dest != filepath.Join(account, "auth.json") {
		t.Fatalf("account login: auth.json links to %q, %v", dest, err)
	}

	env = map[string]string{}
	l.isolateCodexReviewer(LaunchSpec{Harness: domain.ReviewerClaudeCode}, env)
	if len(env) != 0 {
		t.Fatalf("non-Codex reviewer env changed: %v", env)
	}
}

func TestIsolateCodexReviewerFallsBackWithoutAuthFile(t *testing.T) {
	base := t.TempDir()
	env := map[string]string{"CODEX_HOME": base}
	(&agentLauncher{dataDir: t.TempDir()}).isolateCodexReviewer(LaunchSpec{Harness: domain.ReviewerCodex}, env)
	if len(env) != 1 || env["CODEX_HOME"] != base {
		t.Fatalf("env = %v, want the login's own home untouched", env)
	}
}

func TestReviewerRuntimeEnvIsolatesCodexHome(t *testing.T) {
	base := codexLoginFixture(t)
	dataDir := t.TempDir()
	l := &agentLauncher{dataDir: dataDir, executable: os.Executable}
	env := l.runtimeEnv(context.Background(), LaunchSpec{Harness: domain.ReviewerCodex, AccountEnv: map[string]string{"CODEX_HOME": base}}, nil, nil)
	rel, err := filepath.Rel(filepath.Join(dataDir, "codex-reviewer", "homes"), env["CODEX_HOME"])
	if err != nil || !filepath.IsLocal(rel) {
		t.Fatalf("CODEX_HOME = %q, want a home under the data dir", env["CODEX_HOME"])
	}
}
