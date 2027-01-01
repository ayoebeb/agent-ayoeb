package stand_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/notify"
	"github.com/aoagents/agent-orchestrator/backend/internal/orchestratorwait"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/usagelimit"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	sqlite "github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type sentMessage struct {
	id      domain.SessionID
	message string
	options ports.MessageDeliveryOptions
}

type fakeSessions struct {
	views   []domain.Session
	sent    []sentMessage
	sendErr error
	// staged records the files staged for a delivery; stageErr fails staging.
	staged   [][]ports.SpawnAttachment
	stageErr error
	// onSend runs inside a delivery, to change the Stand while it is under way.
	onSend   func() error
	attempts int
}

func (f *fakeSessions) List(_ context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error) {
	var out []domain.Session
	for _, v := range f.views {
		if filter.ProjectID == "" || v.ProjectID == filter.ProjectID {
			out = append(out, v)
		}
	}
	return out, nil
}

func (f *fakeSessions) StageAttachments(_ context.Context, _ domain.SessionID, attachments []ports.SpawnAttachment) ([]string, error) {
	if f.stageErr != nil {
		return nil, f.stageErr
	}
	f.staged = append(f.staged, attachments)
	refs := make([]string, len(attachments))
	for i, a := range attachments {
		refs[i] = fmt.Sprintf(".ao/attachments/shot-%d%s", i, a.Ext)
	}
	return refs, nil
}

func (f *fakeSessions) SendWithOptions(_ context.Context, id domain.SessionID, message string, _ *ports.SpawnAttachment, options ports.MessageDeliveryOptions) error {
	f.attempts++
	if f.onSend != nil {
		if err := f.onSend(); err != nil {
			return err
		}
	}
	if f.sendErr != nil {
		return f.sendErr
	}
	f.sent = append(f.sent, sentMessage{id: id, message: message, options: options})
	return nil
}

// fakePrompts stands in for the usage-limit service: it lists the questions the
// owner can still answer, which is all the Stand shows.
type fakePrompts struct {
	prompts []usagelimit.Prompt
	err     error
}

func (p fakePrompts) ListPrompts(context.Context) ([]usagelimit.Prompt, error) {
	return p.prompts, p.err
}

// racingStore replaces an item between the answer's check and its claim, or
// between reading it as expired and deleting it.
type racingStore struct {
	*sqlite.Store
	beforeClaim   func()
	beforeReclaim func()
}

func (s *racingStore) DeleteExpiredStandItem(ctx context.Context, project domain.ProjectID, id, revision string) (bool, error) {
	if s.beforeReclaim != nil {
		s.beforeReclaim()
	}
	return s.Store.DeleteExpiredStandItem(ctx, project, id, revision)
}

func (s *racingStore) ClaimStandItem(ctx context.Context, project domain.ProjectID, id, revision, token, answer string, at time.Time) (domain.StandItem, bool, error) {
	if s.beforeClaim != nil {
		s.beforeClaim()
	}
	return s.Store.ClaimStandItem(ctx, project, id, revision, token, answer, at)
}

type fixture struct {
	t        *testing.T
	store    *sqlite.Store
	svc      *stand.Service
	sessions *fakeSessions
	now      time.Time
	orch     domain.SessionRecord
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{
		t: t, store: sqlitetest.MustOpen(t), sessions: &fakeSessions{},
		now: time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC),
	}
	f.project("mer", "Mer shop")
	f.orch = f.session("mer", domain.KindOrchestrator)
	f.svc = stand.New(stand.Deps{Store: f.store, Sessions: f.sessions, Clock: func() time.Time { return f.now }})
	return f
}

func (f *fixture) project(id, name string) {
	f.t.Helper()
	if err := f.store.UpsertProject(context.Background(), domain.ProjectRecord{ID: id, Path: "/tmp/" + id, DisplayName: name, RegisteredAt: f.now}); err != nil {
		f.t.Fatalf("seed project: %v", err)
	}
}

func (f *fixture) questionID() string { return domain.StandQuestionID(f.orch.ID) }

func (f *fixture) session(project string, kind domain.SessionKind) domain.SessionRecord {
	f.t.Helper()
	rec, err := f.store.CreateSession(context.Background(), domain.SessionRecord{
		ProjectID: domain.ProjectID(project), Kind: kind, Harness: domain.HarnessClaudeCode,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: f.now}, CreatedAt: f.now, UpdatedAt: f.now,
	})
	if err != nil {
		f.t.Fatalf("seed session: %v", err)
	}
	return rec
}

func (f *fixture) terminate(rec domain.SessionRecord) {
	f.t.Helper()
	rec.IsTerminated = true
	if err := f.store.UpdateSession(context.Background(), rec); err != nil {
		f.t.Fatalf("terminate: %v", err)
	}
}

func (f *fixture) set(in stand.SetInput) (domain.StandItem, stand.SetOutcome) {
	f.t.Helper()
	item, outcome, err := f.svc.Set(context.Background(), f.orch.ID, in)
	if err != nil {
		f.t.Fatalf("set %s: %v", in.ID, err)
	}
	return item, outcome
}

// answer answers the current version of an item, as a client that just read it.
func (f *fixture) answer(project domain.ProjectID, id string, in stand.AnswerInput) (domain.StandItem, error) {
	f.t.Helper()
	if in.Revision == "" {
		item, _, err := f.store.GetStandItem(context.Background(), project, id)
		if err != nil {
			f.t.Fatalf("read %s: %v", id, err)
		}
		if in.Revision = item.Revision; in.Revision == "" {
			in.Revision = "gone"
		}
	}
	return f.svc.Answer(context.Background(), project, id, in)
}

func (f *fixture) items() []stand.Item {
	f.t.Helper()
	view, err := f.svc.List(context.Background(), stand.ListFilter{})
	if err != nil {
		f.t.Fatalf("list: %v", err)
	}
	return view.Items
}

func ids(items []stand.Item) []string {
	out := []string{}
	for _, item := range items {
		out = append(out, item.ID)
	}
	return out
}

func wantCode(t *testing.T, err error, code string) {
	t.Helper()
	var apiErr *apierr.Error
	if !errors.As(err, &apiErr) || apiErr.Code != code {
		t.Fatalf("err = %v, want code %s", err, code)
	}
}

func merge() stand.SetInput {
	return stand.SetInput{
		ID: "merge-42", Group: domain.StandGroupYou, Title: "Merge the invoice export?",
		Detail:  "CI is green.",
		Options: []domain.StandOption{{Label: "Merge now", Recommended: true}, {Label: "Wait"}},
		Command: "gh pr view 42", Link: "https://github.com/o/r/pull/42",
	}
}

func TestSetUpsertsByIDAndKeepsAnAnsweredIdenticalItem(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()

	item, outcome := f.set(merge())
	if outcome != stand.SetCreated || item.ProjectID != "mer" || item.SessionID != f.orch.ID {
		t.Fatalf("outcome = %s item = %+v", outcome, item)
	}
	if _, outcome = f.set(merge()); outcome != stand.SetUnchanged {
		t.Fatalf("same content outcome = %s, want unchanged", outcome)
	}
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption, Option: 0}); err != nil {
		t.Fatalf("answer: %v", err)
	}
	// Restating the same item must not reopen what the owner answered.
	if item, outcome = f.set(merge()); outcome != stand.SetUnchanged || item.Answer != "Merge now" {
		t.Fatalf("restated outcome = %s answer = %q", outcome, item.Answer)
	}
	changed := merge()
	changed.Detail = "A review asked for one change."
	if item, outcome = f.set(changed); outcome != stand.SetUpdated || item.Answered() {
		t.Fatalf("changed outcome = %s answered = %v, want updated and open again", outcome, item.Answered())
	}
	if got := f.items(); len(got) != 1 || got[0].ProjectName != "Mer shop" {
		t.Fatalf("items = %+v", got)
	}

	removed, err := f.svc.Remove(ctx, f.orch.ID, "merge-42")
	if err != nil || !removed {
		t.Fatalf("remove = %v, %v", removed, err)
	}
	if removed, err = f.svc.Remove(ctx, f.orch.ID, "merge-42"); err != nil || removed {
		t.Fatalf("second remove = %v, %v", removed, err)
	}
}

func TestSetRefusesBadItems(t *testing.T) {
	f := newFixture(t)
	worker := f.session("mer", domain.KindWorker)
	cases := map[string]struct {
		session domain.SessionID
		edit    func(*stand.SetInput)
		code    string
	}{
		"a worker":            {worker.ID, func(*stand.SetInput) {}, "NOT_AN_ORCHESTRATOR"},
		"unknown session":     {"mer-99", func(*stand.SetInput) {}, "SESSION_NOT_FOUND"},
		"bad id":              {f.orch.ID, func(in *stand.SetInput) { in.ID = "Merge 42" }, "STAND_ID_INVALID"},
		"reserved id":         {f.orch.ID, func(in *stand.SetInput) { in.ID = f.questionID() }, "STAND_ID_RESERVED"},
		"bad group":           {f.orch.ID, func(in *stand.SetInput) { in.Group = "me" }, "STAND_GROUP_INVALID"},
		"no title":            {f.orch.ID, func(in *stand.SetInput) { in.Title = "  " }, "STAND_TITLE_REQUIRED"},
		"long title":          {f.orch.ID, func(in *stand.SetInput) { in.Title = strings.Repeat("a", stand.MaxTitleRunes+1) }, "STAND_TEXT_TOO_LONG"},
		"file link":           {f.orch.ID, func(in *stand.SetInput) { in.Link = "file:///etc/passwd" }, "STAND_LINK_INVALID"},
		"script link":         {f.orch.ID, func(in *stand.SetInput) { in.Link = "javascript:alert(1)" }, "STAND_LINK_INVALID"},
		"options on others":   {f.orch.ID, func(in *stand.SetInput) { in.Group = domain.StandGroupOthers }, "STAND_OPTIONS_NEED_YOU"},
		"two recommendations": {f.orch.ID, func(in *stand.SetInput) { in.Options[1].Recommended = true }, "STAND_ONE_RECOMMENDED"},
		"duplicate option":    {f.orch.ID, func(in *stand.SetInput) { in.Options[1].Label = "merge now" }, "STAND_OPTION_DUPLICATE"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			in := merge()
			tc.edit(&in)
			_, _, err := f.svc.Set(context.Background(), tc.session, in)
			wantCode(t, err, tc.code)
		})
	}
	if got := f.items(); len(got) != 0 {
		t.Fatalf("items = %+v, want none stored", got)
	}
}

func TestSetStoresCategoryAndDue(t *testing.T) {
	f := newFixture(t)
	in := stand.SetInput{ID: "cancel", Group: domain.StandGroupYou, Title: "Cancel the plan", Category: domain.StandCategoryLater, Due: "2027-03-15"}
	f.set(in)
	stored := f.card("cancel")
	if stored.Category != domain.StandCategoryLater || stored.Due != "2027-03-15" {
		t.Fatalf("category %q due %q, want later 2027-03-15", stored.Category, stored.Due)
	}
	if _, outcome := f.set(in); outcome != stand.SetUnchanged {
		t.Fatalf("restating the same item: %s", outcome)
	}
	in.Category, in.Due = domain.StandCategoryDo, ""
	if _, outcome := f.set(in); outcome != stand.SetUpdated {
		t.Fatalf("changing only the category: %s", outcome)
	}
	if stored = f.card("cancel"); stored.Category != domain.StandCategoryDo || stored.Due != "" {
		t.Fatalf("category %q due %q, want do without a date", stored.Category, stored.Due)
	}
}

func TestFilingAnAnsweredItemKeepsTheAnswer(t *testing.T) {
	for name, refile := range map[string]func(*stand.SetInput){
		"category": func(in *stand.SetInput) { in.Category = domain.StandCategoryDecide },
		"later":    func(in *stand.SetInput) { in.Category = domain.StandCategoryLater },
		"due":      func(in *stand.SetInput) { in.Due = "2027-03-15" },
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			in := merge()
			item, _ := f.set(in)
			answered, err := f.answer(item.ProjectID, item.ID, stand.AnswerInput{Kind: stand.AnswerDone, Revision: item.Revision})
			if err != nil {
				t.Fatal(err)
			}
			before := f.card(item.ID)
			f.now = f.now.Add(time.Hour)
			refile(&in)
			if _, outcome := f.set(in); outcome != stand.SetUpdated {
				t.Fatalf("outcome %s, want updated", outcome)
			}
			after := f.card(item.ID)
			if after.Category != in.Category || after.Due != in.Due {
				t.Fatalf("category %q due %q, want %q %q", after.Category, after.Due, in.Category, in.Due)
			}
			if after.Answer != answered.Answer || !after.AnsweredAt.Equal(before.AnsweredAt) || after.Revision != before.Revision ||
				!after.UpdatedAt.Equal(before.UpdatedAt) || after.SourceSessionID != before.SourceSessionID || after.SourceTurnID != before.SourceTurnID {
				t.Fatalf("filing changed more than the filing:\nbefore %+v\nafter  %+v", before, after)
			}
		})
	}
}

func TestSetRefusesBadCategoryAndDue(t *testing.T) {
	f := newFixture(t)
	for name, in := range map[string]stand.SetInput{
		"unknown category":   {Group: domain.StandGroupYou, Category: "urgent"},
		"category on others": {Group: domain.StandGroupOthers, Category: domain.StandCategoryInfo},
		"due on others":      {Group: domain.StandGroupOthers, Due: "2027-03-15"},
		"not a date":         {Group: domain.StandGroupYou, Due: "next week"},
		"impossible date":    {Group: domain.StandGroupYou, Due: "2027-02-31"},
	} {
		in.ID, in.Title = "bad", "Bad"
		if _, _, err := f.svc.Set(context.Background(), f.orch.ID, in); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestKeepTouchesTheVersionTheOwnerSaw(t *testing.T) {
	f := newFixture(t)
	item, _ := f.set(stand.SetInput{ID: "login", Group: domain.StandGroupYou, Title: "Sign in"})
	f.now = f.now.Add(96 * time.Hour)
	if err := f.svc.Keep(context.Background(), item.ProjectID, "login", item.Revision); err != nil {
		t.Fatal(err)
	}
	kept := f.card("login")
	// updatedAt locates the explanation in chat, so keeping must not move it.
	if !kept.KeptAt.Equal(f.now) || !kept.UpdatedAt.Equal(item.UpdatedAt) || kept.Revision != item.Revision || !kept.CreatedAt.Equal(item.CreatedAt) {
		t.Fatalf("kept %+v, want only keptAt set to %v", kept, f.now)
	}
	if err := f.svc.Keep(context.Background(), item.ProjectID, "login", "another"); err == nil {
		t.Fatal("kept a version the owner did not see")
	}
	if err := f.svc.Keep(context.Background(), item.ProjectID, "gone", "r1"); err == nil {
		t.Fatal("kept an item that is not there")
	}
	f.set(stand.SetInput{ID: "login", Group: domain.StandGroupYou, Title: "Sign in again"})
	if rewritten := f.card("login"); !rewritten.KeptAt.IsZero() {
		t.Fatalf("a new version is still marked kept at %v", rewritten.KeptAt)
	}
}

func TestSetStripsHiddenCharactersFromCopyableText(t *testing.T) {
	f := newFixture(t)
	in := merge()
	in.Title = "Merge\u202E the\nexport?"
	in.Command = "echo one\r\necho\u200B two\x1b[31m"
	item, _ := f.set(in)
	if item.Title != "Merge the export?" {
		t.Fatalf("title = %q", item.Title)
	}
	if item.Command != "echo one\necho two[31m" {
		t.Fatalf("command = %q", item.Command)
	}
}

func TestAnswerSendsTheOwnersWordsOnce(t *testing.T) {
	for name, tc := range map[string]struct {
		in   stand.AnswerInput
		want string
	}{
		"option": {stand.AnswerInput{Kind: stand.AnswerOption, Option: 1}, "Wait"},
		"done":   {stand.AnswerInput{Kind: stand.AnswerDone}, "Gedaan"},
		"text":   {stand.AnswerInput{Kind: stand.AnswerText, Text: " Tomorrow morning "}, "Tomorrow morning"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			stored, _ := f.set(merge())
			tc.in.Revision = stored.Revision

			item, err := f.answer("mer", "merge-42", tc.in)
			if err != nil {
				t.Fatalf("answer: %v", err)
			}
			want := "Antwoord op 'Merge the invoice export?': " + tc.want
			if len(f.sessions.sent) != 1 || f.sessions.sent[0].id != f.orch.ID || f.sessions.sent[0].message != want {
				t.Fatalf("sent = %+v, want %q", f.sessions.sent, want)
			}
			if f.sessions.sent[0].options.AuthoredByUser {
				t.Fatal("the answer goes out like ao send")
			}
			if item.Answer != tc.want || !item.Answered() {
				t.Fatalf("item = %+v", item)
			}
			_, err = f.answer("mer", "merge-42", tc.in)
			wantCode(t, err, "STAND_ITEM_ANSWERED")
			if len(f.sessions.sent) != 1 {
				t.Fatalf("sent twice: %+v", f.sessions.sent)
			}
		})
	}
}

func TestAnswerTextHasNoLengthLimit(t *testing.T) {
	f := newFixture(t)
	stored, _ := f.set(merge())
	long := strings.Repeat("a long reply ", 1539)[:20000]
	item, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerText, Text: long, Revision: stored.Revision})
	if err != nil {
		t.Fatalf("answer: %v", err)
	}
	if item.Answer != strings.TrimSpace(long) {
		t.Fatalf("stored answer has %d characters, want %d", len(item.Answer), len(strings.TrimSpace(long)))
	}
	if len(f.sessions.sent) != 1 || f.sessions.sent[0].message != stand.Message(item.Title, strings.TrimSpace(long)) {
		t.Fatalf("the whole reply is delivered, got %d messages", len(f.sessions.sent))
	}
}

func TestAnswerStagesPastedFilesAndNamesThemInTheMessage(t *testing.T) {
	shots := []ports.SpawnAttachment{{Ext: ".png", Data: []byte("a")}, {Ext: ".png", Data: []byte("b")}}
	for name, tc := range map[string]struct {
		text, answer string
	}{
		"with words":  {" Look at this ", "Look at this"},
		"files alone": {"", "(bijlage)"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			stored, _ := f.set(merge())
			item, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerText, Text: tc.text, Attachments: shots, Revision: stored.Revision})
			if err != nil {
				t.Fatalf("answer: %v", err)
			}
			want := "Antwoord op 'Merge the invoice export?': " + tc.answer +
				"\n\nAttached files (read these files in the workspace for context):\n- .ao/attachments/shot-0.png\n- .ao/attachments/shot-1.png"
			if len(f.sessions.sent) != 1 || f.sessions.sent[0].message != want {
				t.Fatalf("sent = %+v, want %q", f.sessions.sent, want)
			}
			if len(f.sessions.staged) != 1 || len(f.sessions.staged[0]) != 2 {
				t.Fatalf("staged = %+v", f.sessions.staged)
			}
			if item.Answer != tc.answer {
				t.Fatalf("answer = %q", item.Answer)
			}
		})
	}
}

func TestAnswerWithFilesThatCannotBeStagedStaysOpen(t *testing.T) {
	f := newFixture(t)
	stored, _ := f.set(merge())
	f.sessions.stageErr = errors.New("workspace unavailable")
	in := stand.AnswerInput{Kind: stand.AnswerText, Text: "see", Attachments: []ports.SpawnAttachment{{Ext: ".png", Data: []byte("a")}}, Revision: stored.Revision}
	if _, err := f.answer("mer", "merge-42", in); err == nil || err.Error() != "workspace unavailable" {
		t.Fatalf("want the staging error, got %v", err)
	}
	if len(f.sessions.sent) != 0 {
		t.Fatalf("sent = %+v, want nothing", f.sessions.sent)
	}
	f.sessions.stageErr = nil
	if _, err := f.answer("mer", "merge-42", in); err != nil {
		t.Fatalf("retry: %v", err)
	}
}

func TestAnswerRefusesAChangedItemAndUnknownOptions(t *testing.T) {
	f := newFixture(t)
	stored, _ := f.set(merge())
	f.now = f.now.Add(time.Minute)
	changed := merge()
	changed.Options = []domain.StandOption{{Label: "Delete the branch"}}
	changed.Confirm = true
	f.set(changed)

	_, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption, Option: 0, Revision: stored.Revision})
	wantCode(t, err, "STAND_ITEM_CHANGED")
	_, err = f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption, Option: 3})
	wantCode(t, err, "STAND_OPTION_UNKNOWN")
	_, err = f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerText, Text: "  "})
	wantCode(t, err, "STAND_ANSWER_REQUIRED")
	_, err = f.answer("mer", "nope", stand.AnswerInput{Kind: stand.AnswerDone})
	wantCode(t, err, "STAND_ITEM_NOT_FOUND")
	if len(f.sessions.sent) != 0 {
		t.Fatalf("sent = %+v, want nothing", f.sessions.sent)
	}
}

// refused is a send AO refuses before anything reaches the agent.
func refused() error {
	return apierr.Conflict("SESSION_COMPOSER_BUSY", "Session composer has an unsent draft", nil)
}

func TestAnswerThatWasNotDeliveredStaysOpen(t *testing.T) {
	f := newFixture(t)
	f.set(merge())
	f.sessions.sendErr = refused()
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err == nil {
		t.Fatal("want the send error")
	}
	if got := f.items(); len(got) != 1 || got[0].Answered() {
		t.Fatalf("items = %+v, want it still open", got)
	}
	f.sessions.sendErr = nil
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
		t.Fatalf("a fresh send after a known failure: %v", err)
	}
}

// A write the agent never confirmed may still have arrived: the card stays
// answered, says so, and nothing is sent a second time.
func TestUnconfirmedDeliveryIsNeverSentTwice(t *testing.T) {
	for name, sendErr := range map[string]error{
		"unconfirmed terminal write": apierr.Conflict("SESSION_DELIVERY_UNCONFIRMED", "written, no turn started", nil),
		"an error AO does not name":  errors.New("pane write: broken pipe"),
		"a cancelled request":        context.Canceled,
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.set(merge())
			f.sessions.sendErr = sendErr

			item, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone})
			if err != nil || !item.Unconfirmed || item.Answer != stand.DoneAnswer {
				t.Fatalf("item = %+v err = %v, want an unconfirmed answer", item, err)
			}
			f.sessions.sendErr = nil
			_, err = f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone})
			wantCode(t, err, "STAND_ITEM_ANSWERED")
			if f.sessions.attempts != 1 {
				t.Fatalf("attempts = %d, want one send", f.sessions.attempts)
			}
			// The orchestrator's update opens it again.
			changed := merge()
			changed.Detail = "Did my message arrive?"
			if got, _ := f.set(changed); got.Answered() || got.Unconfirmed {
				t.Fatalf("item = %+v, want it open again", got)
			}
		})
	}
}

// An item replaced after the answer was checked must not be claimed by it, also
// when it was removed and set again with the same content.
func TestAnswerClaimsOnlyTheVersionItSaw(t *testing.T) {
	for name, replace := range map[string]func(*fixture){
		"updated": func(f *fixture) {
			changed := merge()
			changed.Title = "Delete the branch?"
			f.set(changed)
		},
		"removed and set again": func(f *fixture) {
			if _, err := f.svc.Remove(context.Background(), f.orch.ID, "merge-42"); err != nil {
				f.t.Fatalf("remove: %v", err)
			}
			f.set(merge())
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			racing := &racingStore{Store: f.store}
			f.svc = stand.New(stand.Deps{Store: racing, Sessions: f.sessions, Clock: func() time.Time { return f.now }})
			stored, _ := f.set(merge())
			racing.beforeClaim = func() { replace(f) }

			_, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone, Revision: stored.Revision})
			wantCode(t, err, "STAND_ITEM_CHANGED")
			got := f.items()
			if len(got) != 1 || got[0].Answered() || got[0].Revision == stored.Revision {
				t.Fatalf("items = %+v, want the replacement open", got)
			}
			if len(f.sessions.sent) != 0 {
				t.Fatalf("sent = %+v, want nothing", f.sessions.sent)
			}
		})
	}
}

// A delivery that fails takes back its own claim only, never the answer given to
// a replacement in the meantime.
func TestFailedDeliveryLeavesAReplacementsAnswer(t *testing.T) {
	f := newFixture(t)
	stored, _ := f.set(merge())
	f.sessions.onSend = func() error {
		f.sessions.onSend = nil
		changed := merge()
		changed.Detail = "A second review came in."
		f.set(changed)
		if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
			t.Fatalf("answer the replacement: %v", err)
		}
		return refused()
	}
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone, Revision: stored.Revision}); err == nil {
		t.Fatal("want the send error")
	}
	if got := f.items(); len(got) != 1 || got[0].Answer != stand.DoneAnswer {
		t.Fatalf("items = %+v, want the replacement still answered", got)
	}
}

func TestAnswerNeedsARevision(t *testing.T) {
	f := newFixture(t)
	f.set(merge())
	_, err := f.svc.Answer(context.Background(), "mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone})
	wantCode(t, err, "STAND_REVISION_REQUIRED")
}

// waitFixture is a fixture whose questions go through the real wait service and
// notification store.
func waitFixture(t *testing.T) (*fixture, *orchestratorwait.Service) {
	t.Helper()
	f := newFixture(t)
	_, waits := bindWaits(f, waitOn{})
	return f, waits
}

// bindWaits connects the fixture's Stand to the real notification and wait
// services.
func bindWaits(f *fixture, settings orchestratorwait.Settings) (*notify.Manager, *orchestratorwait.Service) {
	notifier := notify.New(notify.Deps{Store: f.store, Publisher: notify.NewHub()})
	waits := orchestratorwait.New(orchestratorwait.Deps{Store: f.store, Notifier: notifier, Settings: settings, Cards: f.svc})
	f.svc.Bind(f.sessions)
	return notifier, waits
}

type waitOn struct{}

func (waitOn) OrchestratorWaiting(context.Context) (bool, time.Duration, error) { return true, 0, nil }

type waitOff struct{}

func (waitOff) OrchestratorWaiting(context.Context) (bool, time.Duration, error) {
	return false, 0, nil
}

func openQuestions(t *testing.T, f *fixture) []string {
	t.Helper()
	rows, err := f.store.ListOpenOrchestratorWaiting(context.Background())
	if err != nil {
		t.Fatalf("open waits: %v", err)
	}
	out := []string{}
	for _, row := range rows {
		out = append(out, row.Body)
	}
	return out
}

func (f *fixture) card(id string) domain.StandItem {
	f.t.Helper()
	item, found, err := f.store.GetStandItem(context.Background(), "mer", id)
	if err != nil || !found {
		f.t.Fatalf("card %s: found = %v err = %v", id, found, err)
	}
	return item
}

// An answer is only a message: the question stays open until its orchestrator
// closes it, and no card goes away.
func TestAnsweringNeverTouchesAWaitOrRemovesACard(t *testing.T) {
	f, waits := waitFixture(t)
	ctx := context.Background()
	f.set(merge())
	if _, err := waits.Declare(ctx, f.orch.ID, "Ship today?"); err != nil {
		t.Fatalf("declare: %v", err)
	}
	for _, id := range []string{"merge-42", f.questionID()} {
		if _, err := f.answer("mer", id, stand.AnswerInput{Kind: stand.AnswerText, Text: "Yes"}); err != nil {
			t.Fatalf("answer %s: %v", id, err)
		}
		if got := f.card(id); got.Answer != "Yes" {
			t.Fatalf("card = %+v, want it answered", got)
		}
	}
	if got := openQuestions(t, f); !slices.Equal(got, []string{"Ship today?"}) {
		t.Fatalf("open = %v, want the question still open", got)
	}

	// Its orchestrator closes it.
	if cleared, err := waits.Clear(ctx, f.orch.ID); err != nil || !cleared {
		t.Fatalf("clear = %v, %v", cleared, err)
	}
	if got := ids(f.items()); !slices.Equal(got, []string{"merge-42"}) || len(openQuestions(t, f)) != 0 {
		t.Fatalf("items = %v, want only the question card gone", got)
	}
}

// The notify-user question is a card of its orchestrator's own. No other card
// covers it, and nothing done to another card changes it.
func TestAQuestionIsACardOfItsOwn(t *testing.T) {
	f, waits := waitFixture(t)
	ctx := context.Background()
	f.set(merge())
	if _, err := waits.Declare(ctx, f.orch.ID, "Merge the invoice export?"); err != nil {
		t.Fatalf("declare: %v", err)
	}
	if got := ids(f.items()); !slices.Equal(got, []string{"merge-42", f.questionID()}) {
		t.Fatalf("items = %v, want the item and the question's own card", got)
	}
	own := f.card(f.questionID())

	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
		t.Fatalf("answer the item: %v", err)
	}
	if _, err := f.svc.Remove(ctx, f.orch.ID, "merge-42"); err != nil {
		t.Fatalf("remove the item: %v", err)
	}
	// A second orchestrator asks in the same words: its own card, not this one.
	second := f.session("mer", domain.KindOrchestrator)
	if _, err := waits.Declare(ctx, second.ID, "Merge the invoice export?"); err != nil {
		t.Fatalf("declare as the second: %v", err)
	}
	if got := f.card(f.questionID()); got.Revision != own.Revision || got.Answered() || got.SessionID != f.orch.ID {
		t.Fatalf("card = %+v, want %+v untouched", got, own)
	}
	f.card(domain.StandQuestionID(second.ID))

	if cleared, err := waits.Clear(ctx, second.ID); err != nil || !cleared {
		t.Fatalf("clear = %v, %v", cleared, err)
	}
	if got := ids(f.items()); !slices.Equal(got, []string{f.questionID()}) {
		t.Fatalf("items = %v, want only the first orchestrator's question left", got)
	}
}

// The same words change nothing in any state, also with a reply on its way; new
// words are a new, open version.
func TestRedeclaringTheSameWordsChangesNothing(t *testing.T) {
	for name, tc := range map[string]struct {
		answer, during bool
		sendErr        error
	}{
		"open":                       {},
		"with the reply on its way":  {answer: true, during: true},
		"after an unconfirmed reply": {answer: true, sendErr: apierr.Conflict("SESSION_DELIVERY_UNCONFIRMED", "no turn", nil)},
		"after a sent reply":         {answer: true},
	} {
		for notify, settings := range map[string]orchestratorwait.Settings{"notified": waitOn{}, "notifications off": waitOff{}} {
			t.Run(name+", "+notify, func(t *testing.T) {
				f := newFixture(t)
				_, waits := bindWaits(f, settings)
				declare := func(question string) error {
					_, err := waits.Declare(context.Background(), f.orch.ID, question)
					return err
				}
				if err := declare("Ship today?"); err != nil {
					t.Fatalf("declare: %v", err)
				}
				first := f.card(f.questionID())
				if tc.during {
					f.sessions.onSend = func() error { return declare("Ship today?") }
				}
				f.sessions.sendErr = tc.sendErr
				if tc.answer {
					if _, err := f.answer("mer", f.questionID(), stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
						t.Fatalf("answer: %v", err)
					}
				}
				before := f.card(f.questionID())
				if err := declare("Ship today?"); err != nil {
					t.Fatalf("declare again: %v", err)
				}
				got := f.card(f.questionID())
				if got.Revision != first.Revision || got.Answer != before.Answer || got.Unconfirmed != (tc.sendErr != nil) {
					t.Fatalf("card = %+v, want %+v kept", got, before)
				}
				if tc.answer {
					_, err := f.answer("mer", f.questionID(), stand.AnswerInput{Kind: stand.AnswerDone})
					wantCode(t, err, "STAND_ITEM_ANSWERED")
				}

				if err := declare("Ship tomorrow?"); err != nil {
					t.Fatalf("declare new words: %v", err)
				}
				if got := f.card(f.questionID()); got.Revision == first.Revision || got.Answered() || got.Title != "Ship tomorrow?" {
					t.Fatalf("card = %+v, want a new open version", got)
				}
			})
		}
	}
}

// An answer under way while the item is replaced stays with the version it was
// given to; the new version is open.
func TestALateAnswerStaysOnItsOwnVersion(t *testing.T) {
	f := newFixture(t)
	stored, _ := f.set(merge())
	changed := merge()
	changed.Detail = "A second review came in."
	f.sessions.onSend = func() error {
		f.set(changed)
		return nil
	}
	sent, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone})
	if err != nil || sent.Revision != stored.Revision || sent.Answer != stand.DoneAnswer || sent.Unconfirmed {
		t.Fatalf("answer = %+v %v, want the old version shown as sent", sent, err)
	}
	if got := f.card("merge-42"); got.Answered() || got.Revision == stored.Revision {
		t.Fatalf("card = %+v, want the new version open", got)
	}
}

func TestDismissRemovesOnlyTheVersionSeen(t *testing.T) {
	f, waits := waitFixture(t)
	ctx := context.Background()
	if _, err := waits.Declare(ctx, f.orch.ID, "Ship today?"); err != nil {
		t.Fatalf("declare: %v", err)
	}
	stale, _ := f.set(merge())
	changed := merge()
	changed.Detail = "Updated."
	current, _ := f.set(changed)

	wantCode(t, f.svc.Dismiss(ctx, "mer", "merge-42", ""), "STAND_REVISION_REQUIRED")
	wantCode(t, f.svc.Dismiss(ctx, "mer", "merge-42", stale.Revision), "STAND_ITEM_CHANGED")
	if err := f.svc.Dismiss(ctx, "mer", "merge-42", current.Revision); err != nil {
		t.Fatalf("dismiss: %v", err)
	}
	wantCode(t, f.svc.Dismiss(ctx, "mer", "merge-42", current.Revision), "STAND_ITEM_NOT_FOUND")

	if err := f.svc.Dismiss(ctx, "mer", f.questionID(), f.card(f.questionID()).Revision); err != nil {
		t.Fatalf("dismiss the question card: %v", err)
	}
	if got := openQuestions(t, f); !slices.Equal(got, []string{"Ship today?"}) {
		t.Fatalf("open = %v, want dismissing to leave the question open", got)
	}
	if len(f.items()) != 0 || f.sessions.attempts != 0 {
		t.Fatalf("items = %+v attempts = %d, want nothing left and nothing sent", f.items(), f.sessions.attempts)
	}
}

// Cleanup removes only the version that expired: one set again between reading
// it as expired and deleting it stays.
func TestReclaimKeepsAnItemSetAgainMeanwhile(t *testing.T) {
	f := newFixture(t)
	racing := &racingStore{Store: f.store}
	f.svc = stand.New(stand.Deps{Store: racing, Sessions: f.sessions, Clock: func() time.Time { return f.now }})
	f.set(merge())
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
		t.Fatalf("answer: %v", err)
	}
	f.now = f.now.Add(stand.AnsweredFor)
	racing.beforeReclaim = func() {
		racing.beforeReclaim = nil
		fresh := merge()
		fresh.Title = "Merge the second export?"
		f.set(fresh)
		// Even already answered, it is a new version and not the one that expired.
		if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
			t.Fatalf("answer the fresh question: %v", err)
		}
	}
	f.set(stand.SetInput{ID: "unrelated", Group: domain.StandGroupOthers, Title: "Build"})

	got := f.items()
	if !slices.Equal(ids(got), []string{"merge-42", "unrelated"}) || got[0].Title != "Merge the second export?" {
		t.Fatalf("items = %+v, want the fresh question kept", got)
	}
}

// A full Stand must not swallow a question, and answered items nobody sees any
// more must not fill it.
func TestAFullStandKeepsRoomForTheQuestion(t *testing.T) {
	f, waits := waitFixture(t)
	ctx := context.Background()
	f.set(merge())
	for i := 1; i < stand.MaxItemsPerProject; i++ {
		f.set(stand.SetInput{ID: fmt.Sprintf("item-%d", i), Group: domain.StandGroupYou, Title: fmt.Sprintf("Item %d", i)})
	}
	extra := stand.SetInput{ID: "one-more", Group: domain.StandGroupYou, Title: "One more"}
	_, _, err := f.svc.Set(ctx, f.orch.ID, extra)
	wantCode(t, err, "STAND_FULL")

	for _, question := range []string{"Merge today?", "Something else?"} {
		if _, err := waits.Declare(ctx, f.orch.ID, question); err != nil {
			t.Fatalf("declare: %v", err)
		}
		if got := f.card(f.questionID()); got.Title != question {
			t.Fatalf("card = %+v, want %q waiting", got, question)
		}
	}
	if _, err := f.answer("mer", "item-1", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
		t.Fatalf("answer: %v", err)
	}
	f.now = f.now.Add(stand.AnsweredFor)
	f.set(extra)
	if _, found, _ := f.store.GetStandItem(ctx, "mer", "item-1"); found {
		t.Fatal("want the expired item reclaimed")
	}
}

func TestAnsweredItemsExpireAndItemsPassToTheNextOrchestrator(t *testing.T) {
	f := newFixture(t)
	f.set(merge())
	token := merge()
	token.ID = "token"
	f.set(token)
	if _, err := f.answer("mer", "token", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
		t.Fatalf("answer: %v", err)
	}
	f.now = f.now.Add(stand.AnsweredFor - time.Minute)
	if got := ids(f.items()); !slices.Equal(got, []string{"merge-42", "token"}) {
		t.Fatalf("items = %v, want the answered one still shown", got)
	}
	f.now = f.now.Add(time.Minute)
	if got := ids(f.items()); !slices.Equal(got, []string{"merge-42"}) {
		t.Fatalf("items = %v, want the answered one gone", got)
	}

	f.terminate(f.orch)
	if got := f.items(); len(got) != 0 {
		t.Fatalf("items = %+v, want none while nobody can act", got)
	}
	_, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone})
	wantCode(t, err, "STAND_NO_ORCHESTRATOR")

	next := f.session("mer", domain.KindOrchestrator)
	if got := f.items(); len(got) != 1 || got[0].SessionID != next.ID {
		t.Fatalf("items = %+v, want them passed to %s", got, next.ID)
	}
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
		t.Fatalf("answer: %v", err)
	}
	if last := f.sessions.sent[len(f.sessions.sent)-1]; last.id != next.ID {
		t.Fatalf("sent to %s, want %s", last.id, next.ID)
	}
}

func TestAutomaticItemsAreDerivedAndNeverStored(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.project("other", "Other")
	worker := f.session("mer", domain.KindWorker)
	blocked := f.session("mer", domain.KindWorker)
	done := f.session("mer", domain.KindWorker)
	elsewhere := f.session("other", domain.KindWorker)
	resets := f.now.Add(2 * time.Hour)
	f.sessions.views = []domain.Session{
		{SessionRecord: f.orch, Status: domain.StatusNeedsInput},
		{SessionRecord: worker, Status: domain.StatusUsageLimit, UsageLimit: &domain.SessionUsageLimit{ResetsAt: &resets},
			PRs: []domain.PRFacts{{Number: 9, Merged: true}, {Number: 12, URL: "u12", CI: domain.CIFailing}}},
		{SessionRecord: blocked, Status: domain.StatusNeedsInput},
		{SessionRecord: done, Status: domain.StatusMerged},
		{SessionRecord: elsewhere, Status: domain.StatusWorking},
	}
	review := domain.Review{ID: "rev-1", SessionID: worker.ID, ProjectID: "mer", Harness: domain.ReviewerClaudeCode, CreatedAt: f.now, UpdatedAt: f.now}
	if err := f.store.UpsertReview(ctx, review); err != nil {
		t.Fatalf("upsert review: %v", err)
	}
	if err := f.store.InsertReviewRun(ctx, domain.ReviewRun{ID: "run-1", ReviewID: review.ID, SessionID: worker.ID, Harness: domain.ReviewerClaudeCode,
		TargetSHA: "sha", Status: domain.ReviewRunRunning, Verdict: domain.VerdictNone, CreatedAt: f.now}); err != nil {
		t.Fatalf("insert review run: %v", err)
	}
	if _, err := f.store.PauseRunningReviewRunsByReview(ctx, review.ID, "limit"); err != nil {
		t.Fatalf("pause: %v", err)
	}
	run, err := f.store.CreateAutopilotRun(ctx, domain.AutopilotRun{ID: "ap-1", SessionID: f.orch.ID, ProjectID: "mer", Task: "ship", MaxIterations: 5, StartedAt: f.now, UpdatedAt: f.now})
	if err != nil {
		t.Fatalf("autopilot run: %v", err)
	}
	if _, err := f.store.CreateAutopilotEvent(ctx, domain.AutopilotEvent{ID: "ev-1", RunID: run.ID, SessionID: f.orch.ID,
		Kind: domain.AutopilotEventParked, Summary: "Buy the licence", Detail: "money: it costs 20 euro", CreatedAt: f.now}); err != nil {
		t.Fatalf("parked event: %v", err)
	}
	f.svc.SetUsagePrompts(fakePrompts{prompts: []usagelimit.Prompt{{
		ID: "p1", Provider: "claude", WindowLabel: "5-hour", ResetsAt: &resets, CreatedAt: f.now,
		Sessions: []usagelimit.PromptSession{{ID: worker.ID, ProjectID: "mer"}},
	}}})

	view, err := f.svc.List(ctx, stand.ListFilter{ProjectID: "mer"})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	byKey := map[string]stand.AutoItem{}
	for _, item := range view.Auto {
		byKey[string(item.Kind)+":"+item.Key] = item
	}
	if len(view.Auto) != 6 {
		t.Fatalf("auto = %+v, want orchestrator, two workers, one prompt, one parked, one Autonomous run", view.Auto)
	}
	if got := byKey["orchestrator_input:"+string(f.orch.ID)]; got.Group != domain.StandGroupYou {
		t.Fatalf("orchestrator = %+v", got)
	}
	got := byKey["worker:"+string(worker.ID)]
	if got.Group != domain.StandGroupOthers || got.Status != domain.StatusUsageLimit || got.Review != domain.StandReviewPaused ||
		got.PR == nil || got.PR.Number != 12 || got.PR.CI != domain.CIFailing || got.ResumesAt == nil || got.Who != "claude-code" {
		t.Fatalf("worker = %+v pr = %+v", got, got.PR)
	}
	if got := byKey["worker:"+string(blocked.ID)]; got.Group != domain.StandGroupYou {
		t.Fatalf("blocked worker = %+v", got)
	}
	if got := byKey["usage_prompt:p1"]; got.Group != domain.StandGroupYou || got.Title != "Claude 5-hour" || got.ProjectName != "Mer shop" {
		t.Fatalf("prompt = %+v", got)
	}
	if got := byKey["autopilot_parked:ev-1"]; got.Group != domain.StandGroupYou || got.Title != "Buy the licence" {
		t.Fatalf("parked = %+v", got)
	}
	// The open run is marked on the Stand: working, so in "others", with its round.
	if got := byKey["autonomous:ap-1"]; got.Group != domain.StandGroupOthers || got.Title != "ship" || got.Detail != "1/5" || got.SessionID != f.orch.ID {
		t.Fatalf("autonomous run = %+v", got)
	}
	if len(view.Items) != 0 {
		t.Fatalf("items = %+v, want nothing copied into the table", view.Items)
	}

	// The orchestrator's question card does not hide that it also waits on a
	// prompt, which is a different thing.
	if err := f.svc.WaitDeclared(ctx, f.orch, "Allow it?"); err != nil {
		t.Fatalf("declare: %v", err)
	}
	view, err = f.svc.List(ctx, stand.ListFilter{SessionID: f.orch.ID})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(view.Items) != 1 || !slices.ContainsFunc(view.Auto, func(i stand.AutoItem) bool { return i.Kind == domain.StandAutoOrchestratorInput }) {
		t.Fatalf("items = %+v auto = %+v, want the card and the prompt", view.Items, view.Auto)
	}
}

// The Stand shows exactly the questions the usage-limit service says can still be
// answered: nothing for one it dropped (its sessions ended, it is out of date, no
// account to switch to), and one card per question for each project it touches.
func TestUsagePromptsOnTheStandFollowTheAnswerableQuestions(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.project("other", "Other")
	prompt := func(id string, projects ...domain.ProjectID) usagelimit.Prompt {
		p := usagelimit.Prompt{ID: id, Provider: "codex", WindowLabel: "Usage", CreatedAt: f.now}
		for _, project := range projects {
			p.Sessions = append(p.Sessions, usagelimit.PromptSession{ID: "s-" + domain.SessionID(project), ProjectID: project})
		}
		return p
	}
	cards := func(project domain.ProjectID) []string {
		view, err := f.svc.List(ctx, stand.ListFilter{ProjectID: project})
		if err != nil {
			t.Fatalf("list: %v", err)
		}
		var keys []string
		for _, item := range view.Auto {
			if item.Kind == domain.StandAutoUsagePrompt {
				keys = append(keys, item.Key)
			}
		}
		return keys
	}

	// Nothing bound: no question can be answered, so there is no card.
	if got := cards(""); len(got) != 0 {
		t.Fatalf("unbound cards = %v, want none", got)
	}
	f.svc.SetUsagePrompts(fakePrompts{prompts: []usagelimit.Prompt{prompt("a", "mer"), prompt("b", "mer", "other")}})
	if got := cards(""); !slices.Equal(got, []string{"a", "b"}) {
		t.Fatalf("all-projects cards = %v, want a and b once each", got)
	}
	if got := cards("other"); !slices.Equal(got, []string{"b"}) {
		t.Fatalf("other's cards = %v, want only the question with a session there", got)
	}
	// A question the service no longer lists leaves the Stand at once.
	f.svc.SetUsagePrompts(fakePrompts{prompts: []usagelimit.Prompt{prompt("b", "mer", "other")}})
	if got := cards("mer"); !slices.Equal(got, []string{"b"}) {
		t.Fatalf("cards after a was dropped = %v, want b", got)
	}
	f.svc.SetUsagePrompts(fakePrompts{err: errors.New("down")})
	if _, err := f.svc.List(ctx, stand.ListFilter{}); err == nil {
		t.Fatal("list hid a failing usage-limit source")
	}
}
