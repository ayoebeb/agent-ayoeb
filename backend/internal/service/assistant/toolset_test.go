package assistant

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestToolsetCheckAllowsOnlyTheAssistantsOwnTools(t *testing.T) {
	ok := []string{"mcp__ao__assistant_context", "mcp__ao__assistant_card_set", "mcp__claude_agent_acp__report_file_changes"}
	if err := CheckToolset(ok, []string{"ao", "claude_agent_acp"}); err != nil {
		t.Fatalf("allowed toolset refused: %v", err)
	}
	for name, tc := range map[string]struct{ tools, servers []string }{
		"a shell":                {[]string{"Bash"}, nil},
		"file tools":             {[]string{"Read", "Write", "Edit", "Glob", "Grep"}, nil},
		"web":                    {[]string{"WebFetch", "WebSearch"}, nil},
		"an ao tool that is not": {[]string{"mcp__ao__html_render"}, nil},
		"computer use":           {[]string{"mcp__ao__click"}, nil},
		"an account connector":   {[]string{"mcp__claude_ai_Gmail__send_message"}, []string{"claude_ai_Gmail"}},
		"a user mcp server":      {nil, []string{"payments"}},
		"a skill tool":           {[]string{"Skill"}, nil},
	} {
		if err := CheckToolset(tc.tools, tc.servers); err == nil {
			t.Errorf("%s got through the check", name)
		}
	}
}

func TestToolNamesMatchWhatTheHarnessAllows(t *testing.T) {
	wire := AllowedWireTools()
	names := ToolNames()
	if len(wire) != len(names) {
		t.Fatal("lists differ")
	}
	for i := range names {
		if wire[i] != "mcp__ao__"+names[i] {
			t.Errorf("%s is not named the way the harness names it", names[i])
		}
	}
}

func TestAViolationEndsTheSessionSwitchesOffAndKeepsMemory(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	id := fx.enable(t)
	if _, err := fx.svc.Remember(ctx, id, "prefers short answers", "chat"); err != nil {
		t.Fatal(err)
	}
	// Everything allowed: nothing happens.
	fx.svc.ToolsetReport(ctx, id, []string{"mcp__ao__assistant_context"}, []string{"ao"})
	if len(fx.sessions.killed) != 0 || !fx.svc.settingsEnabled(t) {
		t.Fatal("an allowed toolset must not stop anything")
	}
	// A report for another session is none of the assistant's business.
	fx.svc.ToolsetReport(ctx, "other-session", []string{"Bash"}, nil)
	if len(fx.sessions.killed) != 0 {
		t.Fatal("another session's tools must not end the assistant")
	}
	fx.svc.ToolsetReport(ctx, id, []string{"mcp__ao__assistant_context", "Bash"}, []string{"ao", "mail"})
	if len(fx.sessions.killed) != 1 || fx.sessions.killed[0] != id {
		t.Fatalf("the session was not ended: %v", fx.sessions.killed)
	}
	if fx.svc.settingsEnabled(t) {
		t.Fatal("the assistant must be switched off")
	}
	card, ok := fx.stand.items["assistant-stopped"]
	if !ok || !strings.Contains(card.Detail, "Bash") || card.Category != domain.StandCategoryInfo {
		t.Fatalf("want one plain card that names what was found, got %+v", card)
	}
	if notes, _ := fx.store.ListAssistantNotes(ctx); len(notes) != 1 {
		t.Fatal("memory must stay")
	}
	// A wake gets nowhere while it is off.
	out, err := fx.svc.Wake(ctx, WakeInput{Reason: "x", Message: "hi", Owner: true})
	if err != nil || out != OutcomeOff {
		t.Fatalf("a wake after the stop: %v %v", out, err)
	}
}

func TestTurningItOffEndsTheChatAndKeepsWhatItRemembers(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	id := fx.enable(t)
	if _, err := fx.svc.Remember(ctx, id, "a fact", "chat"); err != nil {
		t.Fatal(err)
	}
	off := false
	if _, err := fx.svc.Update(ctx, UpdateInput{Enabled: &off}); err != nil {
		t.Fatal(err)
	}
	if len(fx.sessions.killed) != 1 {
		t.Fatalf("the chat must end, killed=%v", fx.sessions.killed)
	}
	if notes, _ := fx.store.ListAssistantNotes(ctx); len(notes) != 1 {
		t.Fatal("turning it off must not delete what it remembers")
	}
	if out, _ := fx.svc.Wake(ctx, WakeInput{Reason: "x", Message: "hi", Owner: true}); out != OutcomeOff {
		t.Fatal("no wake may get through while it is off")
	}
	// Another settings change does not end a chat that is already off.
	cap := 5
	if _, err := fx.svc.Update(ctx, UpdateInput{DailyRunCap: &cap}); err != nil {
		t.Fatal(err)
	}
	if len(fx.sessions.killed) != 1 {
		t.Fatal("no second kill")
	}
}

func TestTheChatIsPinnedToClaudeCodeInChatMode(t *testing.T) {
	fx := newFixture(t)
	fx.enable(t)
	cfg := fx.sessions.spawned[0]
	if cfg.Harness != domain.HarnessClaudeCode || cfg.RequestedMode != domain.SessionModeChat {
		t.Fatalf("harness %q mode %q: only Claude Code in chat mode can close its toolset", cfg.Harness, cfg.RequestedMode)
	}
	if !fx.svc.IsAssistant(domain.SessionRecord{ID: fx.svc.SessionID()}) {
		t.Fatal("the stored chat is the assistant")
	}
	if fx.svc.IsAssistant(domain.SessionRecord{ID: "someone", DisplayName: domain.AssistantDisplayName}) {
		t.Fatal("a name alone must not make a session the assistant")
	}
}

// ---- reading: two folders and nothing else ----

func readFixture(t *testing.T) (memory, own, outside string) {
	t.Helper()
	base := t.TempDir()
	memory, own, outside = filepath.Join(base, "memory"), filepath.Join(base, "own"), filepath.Join(base, "secret")
	for dir, file := range map[string]string{memory: "notes.txt", own: "photo-note.txt", outside: "keys.txt"} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, file), []byte("inhoud van "+file), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return memory, own, outside
}

func TestReadStaysInsideTheTwoFolders(t *testing.T) {
	memory, own, outside := readFixture(t)
	roots := []string{memory, own}
	if text, err := readInside(roots, filepath.Join(memory, "notes.txt")); err != nil || !strings.Contains(text, "notes.txt") {
		t.Fatalf("memory file: %q %v", text, err)
	}
	if text, err := readInside(roots, "notes.txt"); err != nil || !strings.Contains(text, "notes.txt") {
		t.Fatalf("relative to the memory folder: %q %v", text, err)
	}
	if text, err := readInside(roots, filepath.Join(own, "photo-note.txt")); err != nil || !strings.Contains(text, "photo-note") {
		t.Fatalf("own folder: %q %v", text, err)
	}
	if list, err := readInside(roots, memory); err != nil || !strings.Contains(list, "notes.txt") {
		t.Fatalf("folder listing: %q %v", list, err)
	}
	refused := map[string]string{
		"other folder":       filepath.Join(outside, "keys.txt"),
		"dot dot":            filepath.Join(memory, "..", "secret", "keys.txt"),
		"relative dot dot":   filepath.Join("..", "secret", "keys.txt"),
		"the parent":         filepath.Dir(memory),
		"a sibling prefix":   memory + "-extra",
		"the home directory": os.TempDir(),
	}
	if runtimeIsWindows() {
		refused["other drive"] = `Z:\keys.txt`
		refused["network path"] = `\\server\share\keys.txt`
		refused["device path"] = `\\?\C:\Windows\win.ini`
	}
	for name, path := range refused {
		if text, err := readInside(roots, path); err == nil {
			t.Errorf("%s was read: %q", name, text)
		}
	}
	if _, err := readInside(nil, "notes.txt"); err == nil {
		t.Error("with no folder at all nothing can be read")
	}
	if _, err := readInside(roots, ""); err == nil {
		t.Error("an empty path")
	}
}

func TestReadFollowsLinksBeforeItDecides(t *testing.T) {
	memory, _, outside := readFixture(t)
	link := filepath.Join(memory, "shortcut")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("no symlinks here: %v", err)
	}
	if text, err := readInside([]string{memory}, filepath.Join(link, "keys.txt")); err == nil {
		t.Fatalf("a link out of the folder was followed: %q", text)
	}
	fileLink := filepath.Join(memory, "keys-link.txt")
	if err := os.Symlink(filepath.Join(outside, "keys.txt"), fileLink); err != nil {
		t.Skipf("no symlinks here: %v", err)
	}
	if text, err := readInside([]string{memory}, fileLink); err == nil {
		t.Fatalf("a file link out of the folder was followed: %q", text)
	}
}

func TestReadRefusesBinaryAndCutsLongFiles(t *testing.T) {
	memory, _, _ := readFixture(t)
	if err := os.WriteFile(filepath.Join(memory, "bin.dat"), []byte{0, 1, 2, 0xff}, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readInside([]string{memory}, "bin.dat"); err == nil {
		t.Error("binary data is not text")
	}
	if err := os.WriteFile(filepath.Join(memory, "big.txt"), []byte(strings.Repeat("a", MaxReadBytes+10)), 0o600); err != nil {
		t.Fatal(err)
	}
	text, err := readInside([]string{memory}, "big.txt")
	if err != nil || !strings.Contains(text, "cut off") || len(text) > MaxReadBytes+100 {
		t.Fatalf("a long file must be cut: %d %v", len(text), err)
	}
}

func TestOnlyTheAssistantCanRead(t *testing.T) {
	fx := newFixture(t)
	memory, own, _ := readFixture(t)
	ctx := context.Background()
	if _, err := fx.svc.Update(ctx, UpdateInput{MemoryFolder: &memory}); err != nil {
		t.Fatal(err)
	}
	id := fx.enable(t)
	rec := fx.store.sessions[id]
	rec.Metadata.WorkspacePath = own
	fx.store.sessions[id] = rec
	if text, err := fx.svc.Read(ctx, id, "notes.txt"); err != nil || !strings.Contains(text, "notes.txt") {
		t.Fatalf("the assistant reads its memory folder: %q %v", text, err)
	}
	fx.addOrchestrator("shop", "orch", 0, false)
	_, err := fx.svc.Read(ctx, "orch", "notes.txt")
	wantCode(t, err, "NOT_THE_ASSISTANT")
}

func runtimeIsWindows() bool { return os.PathSeparator == '\\' }

func (s *Service) settingsEnabled(t *testing.T) bool {
	t.Helper()
	st, err := s.store.GetAssistantSettings(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return st.Enabled
}

func TestNoToolWorksBeforeTheStartCheckHasPassed(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	id := fx.enableUnchecked(t)
	// A session that never reports its tools stays refused, for every action.
	_, err := fx.svc.Context(ctx, id)
	wantCode(t, err, "ASSISTANT_NOT_CHECKED")
	_, err = fx.svc.Read(ctx, id, "notes.txt")
	wantCode(t, err, "ASSISTANT_NOT_CHECKED")
	_, err = fx.svc.SetCard(ctx, id, CardInput{ID: "x", Title: "t"})
	wantCode(t, err, "ASSISTANT_NOT_CHECKED")
	_, err = fx.svc.RemoveCard(ctx, id, "x")
	wantCode(t, err, "ASSISTANT_NOT_CHECKED")
	_, err = fx.svc.Remember(ctx, id, "iets", "owner")
	wantCode(t, err, "ASSISTANT_NOT_CHECKED")

	// A report about another session does not count.
	fx.svc.ToolsetReport(ctx, "someone-else", AllowedWireTools(), []string{ServerName})
	_, err = fx.svc.Context(ctx, id)
	wantCode(t, err, "ASSISTANT_NOT_CHECKED")

	// The report that passes opens it.
	fx.svc.ToolsetReport(ctx, id, AllowedWireTools(), []string{ServerName})
	if _, err := fx.svc.Context(ctx, id); err != nil {
		t.Fatalf("after a passing report: %v", err)
	}
}

func TestAReportWithExtraToolsClosesItAgainEvenAfterAPass(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	id := fx.enable(t)
	if _, err := fx.svc.Context(ctx, id); err != nil {
		t.Fatal(err)
	}
	fx.svc.ToolsetReport(ctx, id, append(AllowedWireTools(), "Bash"), []string{ServerName})
	_, err := fx.svc.Context(ctx, id)
	if err == nil {
		t.Fatal("a session with an extra tool must not act")
	}
}
