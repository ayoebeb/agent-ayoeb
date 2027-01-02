package assistant

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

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
	limit := 5
	if _, err := fx.svc.Update(ctx, UpdateInput{DailyRunCap: &limit}); err != nil {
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
	if !cfg.ClosedToolset {
		t.Fatal("the chat must be created with the durable closed-toolset mark")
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
	if res, err := fx.svc.Read(ctx, id, "notes.txt"); err != nil || !strings.Contains(res.Text, "notes.txt") {
		t.Fatalf("the assistant reads its memory folder: %q %v", res.Text, err)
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

// ---- fail closed: the mark on the session decides, never a cached id ----

func TestAReportBeforeTheChatIdIsStoredIsStillJudged(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	// The real chat reports while Spawn is still running, before the service has
	// stored its id: the report is judged by the mark on the session record.
	fx.sessions.onSpawn = func(rec domain.SessionRecord) {
		fx.svc.ToolsetReport(ctx, rec.ID, append(AllowedWireTools(), "Bash"), []string{ServerName})
	}
	on := true
	_, _ = fx.svc.Update(ctx, UpdateInput{Enabled: &on})
	if len(fx.sessions.killed) == 0 {
		t.Fatal("a report with an extra tool before the id was stored must still end the chat")
	}
	if fx.svc.settingsEnabled(t) {
		t.Fatal("the assistant must be off after the violation")
	}
}

func TestAnEarlyPassingReportStillOpensTheChat(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	var id domain.SessionID
	fx.sessions.onSpawn = func(rec domain.SessionRecord) {
		id = rec.ID
		fx.svc.ToolsetReport(ctx, rec.ID, AllowedWireTools(), []string{ServerName})
	}
	on := true
	if _, err := fx.svc.Update(ctx, UpdateInput{Enabled: &on}); err != nil {
		t.Fatal(err)
	}
	if _, err := fx.svc.Context(ctx, id); err != nil {
		t.Fatalf("a chat that passed its check before its id was stored must work: %v", err)
	}
}

func TestASessionWithoutTheMarkThatClaimsTheClosedToolsetIsStopped(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	fx.enable(t)
	fx.store.mu.Lock()
	fx.store.sessions["plain"] = domain.SessionRecord{ID: "plain", DisplayName: domain.AssistantDisplayName}
	fx.store.mu.Unlock()
	fx.svc.ToolsetReport(ctx, "plain", AllowedWireTools(), []string{ServerName})
	if len(fx.sessions.killed) != 1 || fx.sessions.killed[0] != "plain" {
		t.Fatalf("an unmarked session must end: %v", fx.sessions.killed)
	}
	_, err := fx.svc.Context(ctx, "plain")
	if err == nil {
		t.Fatal("an unmarked session must never become the assistant")
	}
}

func TestAMarkedSessionThatIsNotTheStoredChatIsEnded(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	id := fx.enable(t)
	fx.store.mu.Lock()
	fx.store.sessions["stray"] = domain.SessionRecord{ID: "stray", ClosedToolset: true}
	fx.store.mu.Unlock()
	fx.svc.ToolsetReport(ctx, "stray", AllowedWireTools(), []string{ServerName})
	if len(fx.sessions.killed) != 1 || fx.sessions.killed[0] != "stray" {
		t.Fatalf("the stray marked session must end: %v", fx.sessions.killed)
	}
	if _, err := fx.svc.Context(ctx, id); err != nil {
		t.Fatalf("the real assistant keeps working: %v", err)
	}
}

func TestWhenTheChatIdCannotBeSavedTheChatIsEnded(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	fx.store.failIDSave = true
	on := true
	if _, err := fx.svc.Update(ctx, UpdateInput{Enabled: &on}); err == nil {
		t.Fatal("the failed save must be reported")
	}
	if len(fx.sessions.spawned) != 1 || len(fx.sessions.killed) != 1 {
		t.Fatalf("the chat that was started must be ended: spawned %d killed %d", len(fx.sessions.spawned), len(fx.sessions.killed))
	}
}

func TestAfterARestartNothingIsCheckedUntilTheChatReportsAgain(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	id := fx.enable(t)
	if _, err := fx.svc.Context(ctx, id); err != nil {
		t.Fatal(err)
	}
	// A new daemon process has the same settings and records, but no memory of a check.
	fresh := New(Deps{Store: fx.store, Sessions: fx.sessions, Stand: fx.stand, Limits: fx.limits, Clock: func() time.Time { return fx.now }})
	if err := fresh.Load(ctx); err != nil {
		t.Fatal(err)
	}
	_, err := fresh.Context(ctx, id)
	wantCode(t, err, "ASSISTANT_NOT_CHECKED")
	fresh.ToolsetReport(ctx, id, AllowedWireTools(), []string{ServerName})
	if _, err := fresh.Context(ctx, id); err != nil {
		t.Fatalf("after its report the running chat works again: %v", err)
	}
}

func TestTheStopCardIsPlainDutchWithTheToolNamesLast(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	id := fx.enable(t)
	fx.svc.ToolsetReport(ctx, id, append(AllowedWireTools(), "Bash"), []string{ServerName})
	card := fx.stand.items["assistant-stopped"]
	for _, english := range []string{"session has", "allowed tools", "more than"} {
		if strings.Contains(card.Detail, english) {
			t.Fatalf("English in the card: %q", card.Detail)
		}
	}
	if !strings.HasSuffix(strings.TrimSpace(card.Detail), "Bash.") {
		t.Fatalf("the tool names must come last: %q", card.Detail)
	}
}

// ---- off and on again continues the same conversation when it can be proven ----

// restoringSessions is the fake sessions plus the ability to relaunch an ended chat.
type restoringSessions struct {
	*fakeSessions
	err      error
	restored []domain.SessionID
}

func (r *restoringSessions) RestoreChat(_ context.Context, id domain.SessionID) error {
	if r.err != nil {
		return r.err
	}
	r.restored = append(r.restored, id)
	r.store.mu.Lock()
	defer r.store.mu.Unlock()
	rec := r.store.sessions[id]
	rec.IsTerminated = false
	r.store.sessions[id] = rec
	return nil
}

func offAndOn(t *testing.T, fx *fixture) {
	t.Helper()
	ctx := context.Background()
	off, on := false, true
	if _, err := fx.svc.Update(ctx, UpdateInput{Enabled: &off}); err != nil {
		t.Fatal(err)
	}
	if _, err := fx.svc.Update(ctx, UpdateInput{Enabled: &on}); err != nil {
		t.Fatal(err)
	}
}

func TestSwitchingOnAgainContinuesTheSameChatButTrustsNothingUntilItReportsAgain(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	rs := &restoringSessions{fakeSessions: fx.sessions}
	fx.svc.Bind(rs, fx.stand)
	id := fx.enable(t)
	if _, err := fx.svc.Remember(ctx, id, "houdt van korte berichten", "chat"); err != nil {
		t.Fatal(err)
	}
	offAndOn(t, fx)
	if len(fx.sessions.spawned) != 1 || len(rs.restored) != 1 || rs.restored[0] != id || fx.svc.SessionID() != id {
		t.Fatalf("the same chat must continue: spawned %d restored %v", len(fx.sessions.spawned), rs.restored)
	}
	// It is refused until the relaunched chat passes the start check again.
	_, err := fx.svc.Context(ctx, id)
	wantCode(t, err, "ASSISTANT_NOT_CHECKED")
	fx.svc.ToolsetReport(ctx, id, AllowedWireTools(), []string{ServerName})
	if _, err := fx.svc.Context(ctx, id); err != nil {
		t.Fatalf("after the new report: %v", err)
	}
	if notes, _ := fx.store.ListAssistantNotes(ctx); len(notes) != 1 {
		t.Fatal("notes stay")
	}
	if _, ok := fx.stand.items["assistant-new-chat"]; ok {
		t.Fatal("no new-chat line when the same chat continues")
	}
}

func TestAResumedChatThatFailsTheCheckIsStoppedLikeAnyOther(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	rs := &restoringSessions{fakeSessions: fx.sessions}
	fx.svc.Bind(rs, fx.stand)
	id := fx.enable(t)
	offAndOn(t, fx)
	fx.svc.ToolsetReport(ctx, id, append(AllowedWireTools(), "Bash"), []string{ServerName})
	if fx.svc.settingsEnabled(t) {
		t.Fatal("a resumed chat with an extra tool must switch the assistant off")
	}
	// The next time starts fresh: this chat is not trusted.
	on := true
	if _, err := fx.svc.Update(ctx, UpdateInput{Enabled: &on}); err != nil {
		t.Fatal(err)
	}
	if len(fx.sessions.spawned) != 2 || fx.svc.SessionID() == id {
		t.Fatalf("a new chat must start after a violation: spawned %d", len(fx.sessions.spawned))
	}
}

func TestWhenTheOldChatCannotContinueANewOneStartsAndTheOwnerIsToldInOneLine(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	rs := &restoringSessions{fakeSessions: fx.sessions, err: errors.New("gone")}
	fx.svc.Bind(rs, fx.stand)
	id := fx.enable(t)
	if _, err := fx.svc.Remember(ctx, id, "iets", "chat"); err != nil {
		t.Fatal(err)
	}
	offAndOn(t, fx)
	if len(fx.sessions.spawned) != 2 || fx.svc.SessionID() == id {
		t.Fatalf("a new chat must start: spawned %d", len(fx.sessions.spawned))
	}
	card, ok := fx.stand.items["assistant-new-chat"]
	if !ok || !strings.Contains(card.Detail, "Het vorige gesprek kon niet verder") {
		t.Fatalf("one plain line is expected: %+v", card)
	}
	if notes, _ := fx.store.ListAssistantNotes(ctx); len(notes) != 1 {
		t.Fatal("notes stay")
	}
}

func TestAnOldChatWithoutTheMarkIsNeverContinued(t *testing.T) {
	fx := newFixture(t)
	rs := &restoringSessions{fakeSessions: fx.sessions}
	fx.svc.Bind(rs, fx.stand)
	id := fx.enable(t)
	// A chat from before the mark existed relaunches with a normal toolset.
	fx.store.mu.Lock()
	rec := fx.store.sessions[id]
	rec.ClosedToolset = false
	fx.store.sessions[id] = rec
	fx.store.mu.Unlock()
	offAndOn(t, fx)
	if len(rs.restored) != 0 || len(fx.sessions.spawned) != 2 {
		t.Fatalf("an unmarked chat must not be restored: restored %v spawned %d", rs.restored, len(fx.sessions.spawned))
	}
}
