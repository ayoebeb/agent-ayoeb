package report

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func waitingWorker(mode domain.SessionMode) domain.SessionRecord {
	return domain.SessionRecord{
		ID: "w-1", ProjectID: "web", Kind: domain.KindWorker, Mode: mode, CreatedAt: t0,
		Activity: domain.Activity{State: domain.ActivityWaitingInput, LastActivityAt: t0},
	}
}

func fileWaiting(t *testing.T, fb *MissingReportFallback, mode domain.SessionMode, p domain.PendingPrompt) {
	t.Helper()
	if err := fb.FileWaiting(context.Background(), waitingWorker(mode), p, 2*time.Minute); err != nil {
		t.Fatal(err)
	}
}

func wantNote(t *testing.T, note string, parts ...string) {
	t.Helper()
	for _, part := range parts {
		if !strings.Contains(note, part) {
			t.Fatalf("note lacks %q:\n%s", part, note)
		}
	}
}

func TestWaitingReportIsFiledOncePerRequest(t *testing.T) {
	f := &fakeReports{now: t0.Add(2 * time.Minute)}
	fb := newFallback(f, nil)
	first := domain.ChatPendingPrompt("acp-request:ab:1", domain.ActivityKindApproval, "Edit a note",
		[]byte(`{"toolName":"Edit","input":{"file_path":"/home/u/memory/MEMORY.md","new_string":"x"},"decisions":[{"id":"allow"},{"id":"reject"}]}`), t0)

	fileWaiting(t, fb, domain.SessionModeChat, first)
	fileWaiting(t, fb, domain.SessionModeChat, first)
	if f.count() != 1 {
		t.Fatalf("reports = %d, want 1", f.count())
	}
	if f.reports[0].State != domain.ReportNeedsInput {
		t.Fatalf("state = %s", f.reports[0].State)
	}
	wantNote(t, f.reports[0].Note,
		"AUTOMATIC REPORT", "worker w-1 has been waiting 2 minutes on a permission",
		"Tool: Edit", "Summary: Edit a note", "File or command: /home/u/memory/MEMORY.md", "Offered decisions: allow, reject",
		"ao session approvals ls w-1", "ao session approvals resolve w-1 acp-request:ab:1 --decision <id>",
		"buttons", "ao://sessions/web/w-1", "only their decision counts")

	// A second request of the same session gets its own report.
	fileWaiting(t, fb, domain.SessionModeChat, domain.PendingPrompt{RequestID: "acp-request:ab:2", Question: true, Since: t0})
	if f.count() != 2 {
		t.Fatalf("reports = %d, want 2", f.count())
	}
	wantNote(t, f.reports[1].Note, "on a question",
		"resolve w-1 acp-request:ab:2 --action accept --content '<JSON>'", "keyed by the form fields",
		"the owner's answers", "--action decline|cancel` without --content")

	// Consent to a URL has no form to fill in.
	consent := domain.ChatPendingPrompt("acp-request:ab:3", domain.ActivityKindUserInput, "Sign in",
		[]byte(`{"inputMode":"url","url":"https://example.com/auth?token=x"}`), t0)
	fileWaiting(t, fb, domain.SessionModeChat, consent)
	wantNote(t, f.reports[2].Note, "acp-request:ab:3 --action accept` (consent to the URL, no --content)",
		"File or command: https://example.com/auth")
	if strings.Contains(f.reports[2].Note, "--content '") {
		t.Fatalf("URL consent must not ask for form content:\n%s", f.reports[2].Note)
	}

	// A reused id that is newer than the earlier report is a new request.
	reused := first
	reused.Since = f.now.Add(time.Hour)
	f.now = f.now.Add(time.Hour)
	fileWaiting(t, fb, domain.SessionModeChat, reused)
	if f.count() != 4 {
		t.Fatalf("reports = %d, want 4", f.count())
	}
}

func TestWaitingReportNamesATerminalPrompt(t *testing.T) {
	f := &fakeReports{now: t0.Add(2 * time.Minute)}
	fb := newFallback(f, nil)
	// A prompt from before this waiting stretch is not the one on screen.
	fb.SessionPrompted("w-1", "Bash", "old command", t0.Add(-time.Minute))
	fb.SessionPrompted("w-1", "Edit", "notes\nfile.md", t0)

	fileWaiting(t, fb, domain.SessionModeTUI, domain.PendingPrompt{Since: t0})
	fileWaiting(t, fb, domain.SessionModeTUI, domain.PendingPrompt{Since: t0})
	if f.count() != 1 {
		t.Fatalf("reports = %d, want 1", f.count())
	}
	wantNote(t, f.reports[0].Note, "Tool: Edit", "File or command: notes file.md",
		"answer it in the session's terminal", "ao://sessions/web/w-1")

	fileWaiting(t, fb, domain.SessionModeTUI, domain.PendingPrompt{Since: t0.Add(time.Hour)})
	if f.count() != 2 || strings.Contains(f.reports[1].Note, "Tool:") {
		t.Fatalf("a later stretch must be reported without the old prompt: %+v", f.reports)
	}
}

func TestWaitingReportDoesNotHideALaterMissingReport(t *testing.T) {
	f := &fakeReports{now: t0.Add(2 * time.Minute)}
	fb := newFallback(f, nil)
	fb.SessionMessageReceived("w-1", t0.Add(time.Minute))
	fileWaiting(t, fb, domain.SessionModeChat, domain.PendingPrompt{RequestID: "r1", Since: t0})

	fb.SessionTurnIdle(idleWorker(), "stop", "done, I think")
	if f.count() != 2 || !strings.Contains(f.reports[1].Note, "stopped without running `ao report`") {
		t.Fatalf("missing report was not filed: %+v", f.reports)
	}
}
