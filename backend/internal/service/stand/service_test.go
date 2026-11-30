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
	// onSend runs inside a delivery, to change the Stand while it is under way.
	onSend   func() error
	attempts int
	// last is the message of the delivery under way or last tried.
	last string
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

func (f *fakeSessions) SendWithOptions(_ context.Context, id domain.SessionID, message string, _ *ports.SpawnAttachment, options ports.MessageDeliveryOptions) error {
	f.attempts++
	f.last = message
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

type fakeReplies struct {
	replied []domain.SessionID
	texts   []string
}

func (f *fakeReplies) AnswerQuestion(_ context.Context, id domain.SessionID, _, text string) {
	f.replied = append(f.replied, id)
	f.texts = append(f.texts, text)
}

// promptStore stands in for the usage-limit tables, whose rows need a real
// conversation turn behind them.
type promptStore struct {
	*sqlite.Store
	prompt domain.UsageLimitPrompt
	stops  []domain.UsageLimitStop
}

func (s promptStore) ListOpenUsageLimitPrompts(context.Context) ([]domain.UsageLimitPrompt, error) {
	return []domain.UsageLimitPrompt{s.prompt}, nil
}

func (s promptStore) ListUsageLimitPromptStops(context.Context, string) ([]domain.UsageLimitStop, error) {
	return s.stops, nil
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

func (s *racingStore) AnswerStandItem(ctx context.Context, project domain.ProjectID, id, revision, answer string, at time.Time) (domain.StandItem, bool, error) {
	if s.beforeClaim != nil {
		s.beforeClaim()
	}
	return s.Store.AnswerStandItem(ctx, project, id, revision, answer, at)
}

type fixture struct {
	t        *testing.T
	store    *sqlite.Store
	svc      *stand.Service
	sessions *fakeSessions
	replies  *fakeReplies
	now      time.Time
	orch     domain.SessionRecord
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{
		t: t, store: sqlitetest.MustOpen(t), sessions: &fakeSessions{}, replies: &fakeReplies{},
		now: time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC),
	}
	f.project("mer", "Mer shop")
	f.orch = f.session("mer", domain.KindOrchestrator)
	f.svc = stand.New(stand.Deps{Store: f.store, Sessions: f.sessions, Replies: f.replies, Clock: func() time.Time { return f.now }})
	return f
}

func (f *fixture) project(id, name string) {
	f.t.Helper()
	if err := f.store.UpsertProject(context.Background(), domain.ProjectRecord{ID: id, Path: "/tmp/" + id, DisplayName: name, RegisteredAt: f.now}); err != nil {
		f.t.Fatalf("seed project: %v", err)
	}
}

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
		"reserved id":         {f.orch.ID, func(in *stand.SetInput) { in.ID = domain.StandWaitingItemID }, "STAND_ID_RESERVED"},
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
			if !f.sessions.sent[0].options.AuthoredByUser {
				t.Fatal("the answer is the owner's own message")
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
	if len(f.replies.replied) != 0 {
		t.Fatalf("replied = %v, want the wait left open", f.replies.replied)
	}
	f.sessions.sendErr = nil
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
		t.Fatalf("a fresh send after a known failure: %v", err)
	}
}

// A write the agent never confirmed may still have arrived: the claim is kept,
// the card says so, and nothing is sent a second time.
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
			if f.sessions.attempts != 1 || len(f.replies.replied) != 0 {
				t.Fatalf("attempts = %d replied = %v, want one send and the question left open", f.sessions.attempts, f.replies.replied)
			}
			f.now = f.now.Add(2 * stand.AnsweredFor)
			if got := f.items(); len(got) != 1 || !got[0].Unconfirmed {
				t.Fatalf("items = %+v, want it still shown", got)
			}
			// The orchestrator's update is what moves it on.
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
			f.svc = stand.New(stand.Deps{Store: racing, Sessions: f.sessions, Replies: f.replies, Clock: func() time.Time { return f.now }})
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
	notifier := notify.New(notify.Deps{Store: f.store, Publisher: notify.NewHub(), WaitClosed: f.svc.WaitClosed})
	waits := orchestratorwait.New(orchestratorwait.Deps{Store: f.store, Notifier: notifier, Settings: waitOn{}, Cards: f.svc})
	f.svc.Bind(f.sessions, waits)
	return f, waits
}

type waitOn struct{}

func (waitOn) OrchestratorWaiting(context.Context) (bool, time.Duration, error) { return true, 0, nil }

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

// submit is the terminal agent's hook reporting the answer it was typed: it must
// be claimed, and settles the question it was for.
func submit(t *testing.T, f *fixture) {
	t.Helper()
	settle, ok := f.svc.ClaimPrompt(f.orch.ID, f.sessions.last)
	if !ok {
		t.Fatalf("the typed answer %q was not claimed", f.sessions.last)
	}
	settle(context.Background())
}

func TestAnsweringAnotherCardLeavesTheQuestionOpen(t *testing.T) {
	f, waits := waitFixture(t)
	ctx := context.Background()
	f.set(merge())
	if _, err := waits.Declare(ctx, f.orch.ID, "Ship today?"); err != nil {
		t.Fatalf("declare: %v", err)
	}

	// The last ordinary card: the notify-user question still needs its answer,
	// also once the terminal reports the answer as the user's prompt.
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
		t.Fatalf("answer: %v", err)
	}
	if !f.sessions.sent[0].options.AuthoredByUser {
		t.Fatal("the answer is the owner's own message")
	}
	submit(t, f)
	if got := openQuestions(t, f); !slices.Equal(got, []string{"Ship today?"}) {
		t.Fatalf("open = %v, want the question still open", got)
	}
	if got := ids(f.items()); !slices.Contains(got, domain.StandWaitingItemID) {
		t.Fatalf("items = %v, want the question card kept", got)
	}

	if _, err := f.answer("mer", domain.StandWaitingItemID, stand.AnswerInput{Kind: stand.AnswerText, Text: "Yes"}); err != nil {
		t.Fatalf("answer the question: %v", err)
	}
	if got := openQuestions(t, f); len(got) != 0 {
		t.Fatalf("open = %v, want the question answered", got)
	}
	submit(t, f)
}

func TestAnsweringTheQuestionsItemClosesItWhateverElseWaits(t *testing.T) {
	for name, declare := range map[string]func(*orchestratorwait.Service, domain.SessionID) error{
		"named with --item": func(w *orchestratorwait.Service, id domain.SessionID) error {
			_, err := w.DeclareAbout(context.Background(), id, "Merge now or wait?", "merge-42")
			return err
		},
		"titled as the question": func(w *orchestratorwait.Service, id domain.SessionID) error {
			_, err := w.Declare(context.Background(), id, "Merge the invoice export?")
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			f, waits := waitFixture(t)
			f.set(merge())
			other := merge()
			other.ID, other.Title = "token", "Add the token"
			f.set(other)
			if err := declare(waits, f.orch.ID); err != nil {
				t.Fatalf("declare: %v", err)
			}

			if _, err := f.answer("mer", "token", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
				t.Fatalf("answer: %v", err)
			}
			submit(t, f)
			if got := openQuestions(t, f); len(got) != 1 {
				t.Fatalf("open = %v, want the question left open by an unrelated card", got)
			}
			f.set(func() stand.SetInput { in := other; in.Detail = "Still needed."; return in }())

			if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption, Option: 0}); err != nil {
				t.Fatalf("answer the question's item: %v", err)
			}
			if got := openQuestions(t, f); len(got) != 0 {
				t.Fatalf("open = %v, want the question closed although another card waits", got)
			}
		})
	}
}

// A question already answered in the chat no longer belongs to its card.
func TestAClosedQuestionNoLongerBelongsToItsItem(t *testing.T) {
	f, waits := waitFixture(t)
	ctx := context.Background()
	f.set(merge())
	if _, err := waits.DeclareAbout(ctx, f.orch.ID, "Merge now or wait?", "merge-42"); err != nil {
		t.Fatalf("declare: %v", err)
	}
	waits.UserReplied(ctx, f.orch.ID)
	if got := f.items(); len(got) != 1 || got[0].AskedBy != "" {
		t.Fatalf("items = %+v, want the item kept and unlinked", got)
	}
}

// A question follows the card the owner can answer: a named item that cannot be
// answered gets a card of its own, with the notification on or off.
func TestAQuestionAboutAnUnanswerableItemGetsItsOwnCard(t *testing.T) {
	for name, prepare := range map[string]func(*fixture){
		"an item waiting on others": func(f *fixture) {
			f.set(stand.SetInput{ID: "merge-42", Group: domain.StandGroupOthers, Title: "Store review"})
		},
		"an answered item": func(f *fixture) {
			f.set(merge())
			if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
				f.t.Fatalf("answer: %v", err)
			}
		},
	} {
		for _, settings := range []orchestratorwait.Settings{waitOn{}, waitOff{}} {
			t.Run(fmt.Sprintf("%s, %T", name, settings), func(t *testing.T) {
				f := newFixture(t)
				notifier := notify.New(notify.Deps{Store: f.store, Publisher: notify.NewHub(), WaitClosed: f.svc.WaitClosed})
				waits := orchestratorwait.New(orchestratorwait.Deps{Store: f.store, Notifier: notifier, Settings: settings, Cards: f.svc})
				f.svc.Bind(f.sessions, waits)
				prepare(f)
				if _, err := waits.DeclareAbout(context.Background(), f.orch.ID, "Ship today?", "merge-42"); err != nil {
					t.Fatalf("declare: %v", err)
				}
				got := f.items()
				i := slices.IndexFunc(got, func(i stand.Item) bool { return i.ID == domain.StandWaitingItemID })
				if i < 0 || got[i].Answered() || got[i].Title != "Ship today?" || got[i].AskedBy != f.orch.ID {
					t.Fatalf("items = %+v, want a card to answer the question on", got)
				}
			})
		}
	}
}

// The same holds when the item stops being answerable after the declaration.
func TestAnOpenQuestionKeepsACardWhenItsItemGoes(t *testing.T) {
	for name, drop := range map[string]func(*fixture){
		"removed": func(f *fixture) {
			if _, err := f.svc.Remove(context.Background(), f.orch.ID, "merge-42"); err != nil {
				f.t.Fatalf("remove: %v", err)
			}
		},
		"moved to others": func(f *fixture) {
			f.set(stand.SetInput{ID: "merge-42", Group: domain.StandGroupOthers, Title: "Merging"})
		},
	} {
		t.Run(name, func(t *testing.T) {
			f, waits := waitFixture(t)
			f.set(merge())
			if _, err := waits.DeclareAbout(context.Background(), f.orch.ID, "Merge now or wait?", "merge-42"); err != nil {
				t.Fatalf("declare: %v", err)
			}
			drop(f)
			card, found, err := f.store.GetStandItem(context.Background(), "mer", domain.StandWaitingItemID)
			if err != nil || !found || card.Title != "Merge now or wait?" || card.AskedBy != f.orch.ID {
				t.Fatalf("card = %+v found = %v err = %v", card, found, err)
			}
			if _, err := f.answer("mer", domain.StandWaitingItemID, stand.AnswerInput{Kind: stand.AnswerText, Text: "Merge"}); err != nil {
				t.Fatalf("answer: %v", err)
			}
			if got := openQuestions(t, f); len(got) != 0 {
				t.Fatalf("open = %v, want it answered", got)
			}
		})
	}
}

// A question declared while an answer is still being delivered is a new one,
// also in the same words: the old answer must not close it.
func TestAFollowUpDeclaredDuringDeliveryStaysOpen(t *testing.T) {
	for name, tc := range map[string]struct{ about, followUp string }{
		"a new question":               {"", "Ship tomorrow instead?"},
		"the same words again":         {"", "Ship today?"},
		"after answering a named item": {"merge-42", "And the changelog?"},
	} {
		t.Run(name, func(t *testing.T) {
			f, waits := waitFixture(t)
			ctx := context.Background()
			f.set(merge())
			if _, err := waits.DeclareAbout(ctx, f.orch.ID, "Ship today?", tc.about); err != nil {
				t.Fatalf("declare: %v", err)
			}
			answered := domain.StandWaitingItemID
			if tc.about != "" {
				answered = tc.about
			}
			f.sessions.onSend = func() error {
				_, err := waits.Declare(ctx, f.orch.ID, tc.followUp)
				return err
			}
			if _, err := f.answer("mer", answered, stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
				t.Fatalf("answer: %v", err)
			}
			if got := openQuestions(t, f); !slices.Equal(got, []string{tc.followUp}) {
				t.Fatalf("open = %v, want only the follow-up", got)
			}
			card, found, err := f.store.GetStandItem(ctx, "mer", domain.StandWaitingItemID)
			if err != nil || !found || card.Answered() || card.Title != tc.followUp {
				t.Fatalf("card = %+v found = %v err = %v, want the follow-up waiting", card, found, err)
			}
		})
	}
}

type waitOff struct{}

func (waitOff) OrchestratorWaiting(context.Context) (bool, time.Duration, error) {
	return false, 0, nil
}

// The terminal reports the typed answer at its own moment, which can be after
// the orchestrator declared a follow-up while the send was still waiting.
func TestATerminalPromptNeverClosesAFollowUp(t *testing.T) {
	for name, tc := range map[string]struct {
		followUp   string
		hookInSend bool
	}{
		"reported while sending":              {"Ship tomorrow instead?", true},
		"reported while sending, same words":  {"Ship today?", true},
		"reported after the send returned":    {"Ship tomorrow instead?", false},
		"reported after the send, same words": {"Ship today?", false},
	} {
		t.Run(name, func(t *testing.T) {
			f, waits := waitFixture(t)
			ctx := context.Background()
			if _, err := waits.Declare(ctx, f.orch.ID, "Ship today?"); err != nil {
				t.Fatalf("declare: %v", err)
			}
			f.sessions.onSend = func() error {
				if _, err := waits.Declare(ctx, f.orch.ID, tc.followUp); err != nil {
					return err
				}
				if tc.hookInSend {
					submit(t, f)
				}
				return nil
			}
			if _, err := f.answer("mer", domain.StandWaitingItemID, stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
				t.Fatalf("answer: %v", err)
			}
			if !tc.hookInSend {
				submit(t, f)
			}
			if got := openQuestions(t, f); !slices.Equal(got, []string{tc.followUp}) {
				t.Fatalf("open = %v, want only the follow-up", got)
			}
			card, found, err := f.store.GetStandItem(ctx, "mer", domain.StandWaitingItemID)
			if err != nil || !found || card.Answered() || card.AskedBy != f.orch.ID {
				t.Fatalf("card = %+v found = %v err = %v, want the follow-up waiting", card, found, err)
			}
		})
	}
}

// A reported prompt proves an unconfirmed answer arrived, whether it comes after
// the send gave up or before it did: the card is confirmed, stops counting and
// expires like any other.
func TestAReportedPromptConfirmsTheAnswer(t *testing.T) {
	for name, whileSending := range map[string]bool{"after the send gave up": false, "before the send gave up": true} {
		t.Run(name, func(t *testing.T) {
			f, waits := waitFixture(t)
			if _, err := waits.Declare(context.Background(), f.orch.ID, "Ship today?"); err != nil {
				t.Fatalf("declare: %v", err)
			}
			unconfirmed := apierr.Conflict("SESSION_DELIVERY_UNCONFIRMED", "written, no turn started", nil)
			if whileSending {
				f.sessions.onSend = func() error {
					submit(t, f)
					return unconfirmed
				}
			} else {
				f.sessions.sendErr = unconfirmed
			}
			item, err := f.answer("mer", domain.StandWaitingItemID, stand.AnswerInput{Kind: stand.AnswerDone})
			if err != nil {
				t.Fatalf("answer: %v", err)
			}
			if !whileSending {
				if got := openQuestions(t, f); len(got) != 1 || !item.Unconfirmed {
					t.Fatalf("open = %v item = %+v, want it open while unconfirmed", got, item)
				}
				submit(t, f)
			} else if item.Unconfirmed {
				t.Fatalf("item = %+v, want it delivered", item)
			}
			if got := openQuestions(t, f); len(got) != 0 {
				t.Fatalf("open = %v, want it answered", got)
			}
			stored, found, err := f.store.GetStandItem(context.Background(), "mer", domain.StandWaitingItemID)
			if err != nil || !found || stored.Unconfirmed || stored.Answer != stand.DoneAnswer {
				t.Fatalf("stored = %+v found = %v err = %v, want a confirmed answer", stored, found, err)
			}
			f.now = f.now.Add(stand.AnsweredFor)
			if got := f.items(); len(got) != 0 {
				t.Fatalf("items = %+v, want the confirmed card to expire", got)
			}
		})
	}
}

// After a send that could not be confirmed, what the user types next is theirs:
// it must not be taken for the Stand's answer.
func TestAGenuineReplyAfterAnUnconfirmedSendIsNotClaimed(t *testing.T) {
	f := newFixture(t)
	f.set(merge())
	f.sessions.sendErr = apierr.Conflict("SESSION_DELIVERY_UNCONFIRMED", "written, no turn started", nil)
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
		t.Fatalf("answer: %v", err)
	}
	for _, reply := range []string{"", "   ", "Never mind, wait with that", "Gedaan"} {
		if _, ok := f.svc.ClaimPrompt(f.orch.ID, reply); ok {
			t.Fatalf("claimed the user's own prompt %q", reply)
		}
	}
	if got := f.items(); len(got) != 1 || !got[0].Unconfirmed {
		t.Fatalf("items = %+v, want it still unconfirmed", got)
	}
}

func TestClaimPromptRecognisesOnlyWhatTheStandTyped(t *testing.T) {
	f := newFixture(t)
	claimed := func(session domain.SessionID, prompt string) bool {
		_, ok := f.svc.ClaimPrompt(session, prompt)
		return ok
	}
	round := 0
	answer := func() {
		round++
		f.set(func() stand.SetInput { in := merge(); in.Detail = fmt.Sprintf("Round %d", round); return in }())
		if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
			t.Fatalf("answer: %v", err)
		}
	}
	const typed = "Antwoord op 'Merge the invoice export?': Gedaan"

	answer()
	for _, other := range []string{"", "Merge it", "As I said: " + typed, "Why did you send " + typed + " yesterday?"} {
		if claimed(f.orch.ID, other) {
			t.Fatalf("claimed %q", other)
		}
	}
	if claimed("mer-99", typed) {
		t.Fatal("claimed another session's prompt")
	}
	if !claimed(f.orch.ID, "  "+typed+"\n") || claimed(f.orch.ID, typed) {
		t.Fatal("want the typed answer claimed exactly once")
	}
	answer()
	if !claimed(f.orch.ID, "AO ORCHESTRATOR DIRECTIVE\n\nUSER MESSAGE:\n"+typed) {
		t.Fatal("want it claimed behind an agent's preamble")
	}
	answer()
	f.now = f.now.Add(time.Hour)
	if claimed(f.orch.ID, typed) {
		t.Fatal("claimed an answer typed too long ago")
	}
	// An answer that never reached the agent leaves nothing to claim.
	f.set(merge())
	f.sessions.sendErr = refused()
	if _, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err == nil {
		t.Fatal("want the send error")
	}
	if claimed(f.orch.ID, typed) {
		t.Fatal("claimed an answer that was never typed")
	}
}

// Cleanup removes only the version that expired: one set again between reading
// it as expired and deleting it stays.
func TestReclaimKeepsAnItemSetAgainMeanwhile(t *testing.T) {
	f := newFixture(t)
	racing := &racingStore{Store: f.store}
	f.svc = stand.New(stand.Deps{Store: racing, Sessions: f.sessions, Replies: f.replies, Clock: func() time.Time { return f.now }})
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

// A card that takes over another question is a new version: a choice made for
// the earlier question must not answer the later one.
func TestANewQuestionOnACardRefusesTheOldChoice(t *testing.T) {
	f, waits := waitFixture(t)
	ctx := context.Background()
	stored, _ := f.set(merge())
	declare := func(question string) domain.StandItem {
		t.Helper()
		if _, err := waits.DeclareAbout(ctx, f.orch.ID, question, "merge-42"); err != nil {
			t.Fatalf("declare: %v", err)
		}
		item, _, err := f.store.GetStandItem(ctx, "mer", "merge-42")
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		return item
	}
	first := declare("Merge now?")
	if first.Revision == stored.Revision || first.AskedQuestion != "Merge now?" {
		t.Fatalf("item = %+v, want a new version showing the question", first)
	}
	if again := declare("Merge now?"); again.Revision != first.Revision {
		t.Fatalf("revision changed on an identical redeclaration: %s -> %s", first.Revision, again.Revision)
	}
	second := declare("And delete the branch too?")
	if second.Revision == first.Revision {
		t.Fatalf("item = %+v, want a new version for the new question", second)
	}
	_, err := f.answer("mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption, Option: 0, Revision: first.Revision})
	wantCode(t, err, "STAND_ITEM_CHANGED")
	if got := openQuestions(t, f); !slices.Equal(got, []string{"And delete the branch too?"}) || len(f.sessions.sent) != 0 {
		t.Fatalf("open = %v sent = %v, want the follow-up untouched", got, f.sessions.sent)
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

	card := func(title string) {
		t.Helper()
		item, found, err := f.store.GetStandItem(ctx, "mer", domain.StandWaitingItemID)
		if err != nil || !found || item.Title != title || item.AskedBy != f.orch.ID {
			t.Fatalf("card = %+v found = %v err = %v, want %q waiting", item, found, err, title)
		}
	}
	if _, err := waits.DeclareAbout(ctx, f.orch.ID, "Merge now?", "merge-42"); err != nil {
		t.Fatalf("declare: %v", err)
	}
	f.set(stand.SetInput{ID: "merge-42", Group: domain.StandGroupOthers, Title: "Merging"})
	card("Merge now?")
	if _, err := waits.Declare(ctx, f.orch.ID, "Something else?"); err != nil {
		t.Fatalf("declare: %v", err)
	}
	card("Something else?")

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

func TestWaitingQuestionBecomesOneCard(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	if err := f.svc.WaitDeclared(ctx, f.orch, "Ship today?", ""); err != nil {
		t.Fatalf("declare: %v", err)
	}
	got := f.items()
	if len(got) != 1 || got[0].ID != domain.StandWaitingItemID || got[0].Group != domain.StandGroupYou || got[0].Title != "Ship today?" {
		t.Fatalf("items = %+v", got)
	}
	// A different question replaces the card.
	if err := f.svc.WaitDeclared(ctx, f.orch, "Ship tomorrow?", ""); err != nil {
		t.Fatalf("declare: %v", err)
	}
	if got = f.items(); len(got) != 1 || got[0].Title != "Ship tomorrow?" {
		t.Fatalf("items = %+v", got)
	}
	// Closed from anywhere else: the card goes.
	f.svc.WaitClosed(ctx, f.orch.ID)
	if got = f.items(); len(got) != 0 {
		t.Fatalf("items = %+v, want the card closed", got)
	}

	// A question about an item already on the Stand adds no second card.
	f.set(merge())
	for _, about := range [][2]string{{"Which one?", "merge-42"}, {"merge the invoice export?", ""}} {
		if err := f.svc.WaitDeclared(ctx, f.orch, about[0], about[1]); err != nil {
			t.Fatalf("declare: %v", err)
		}
		if got = f.items(); !slices.Equal(ids(got), []string{"merge-42"}) {
			t.Fatalf("items for %v = %v, want only the item", about, ids(got))
		}
	}
}

func TestAnsweredWaitingCardStaysAfterTheWaitCloses(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	if err := f.svc.WaitDeclared(ctx, f.orch, "Ship today?", ""); err != nil {
		t.Fatalf("declare: %v", err)
	}
	if _, err := f.answer("mer", domain.StandWaitingItemID, stand.AnswerInput{Kind: stand.AnswerText, Text: "Yes"}); err != nil {
		t.Fatalf("answer: %v", err)
	}
	if !slices.Equal(f.replies.texts, []string{"Yes"}) {
		t.Fatalf("texts = %v, want the answer recorded for the question", f.replies.texts)
	}
	f.svc.WaitClosed(ctx, f.orch.ID)
	if got := f.items(); len(got) != 1 || got[0].Answer != "Yes" {
		t.Fatalf("items = %+v, want the answered card kept", got)
	}
	removed, err := f.svc.WaitWithdrawn(ctx, f.orch)
	if err != nil || !removed || len(f.items()) != 0 {
		t.Fatalf("withdraw = %v, %v, items %+v", removed, err, f.items())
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
	f.svc = stand.New(stand.Deps{Sessions: f.sessions, Replies: f.replies, Clock: func() time.Time { return f.now }, Store: promptStore{
		Store:  f.store,
		prompt: domain.UsageLimitPrompt{ID: "p1", WindowKey: "acc|w", Provider: "claude", WindowLabel: "5-hour", ResetsAt: &resets, CreatedAt: f.now},
		stops:  []domain.UsageLimitStop{{SessionID: worker.ID, ProjectID: "mer"}},
	}})

	view, err := f.svc.List(ctx, stand.ListFilter{ProjectID: "mer"})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	byKey := map[string]stand.AutoItem{}
	for _, item := range view.Auto {
		byKey[string(item.Kind)+":"+item.Key] = item
	}
	if len(view.Auto) != 5 {
		t.Fatalf("auto = %+v, want orchestrator, two workers, one prompt, one parked", view.Auto)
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
	if len(view.Items) != 0 {
		t.Fatalf("items = %+v, want nothing copied into the table", view.Items)
	}

	// An orchestrator whose question has a card is not listed a second time.
	if err := f.svc.WaitDeclared(ctx, f.orch, "Allow it?", ""); err != nil {
		t.Fatalf("declare: %v", err)
	}
	view, err = f.svc.List(ctx, stand.ListFilter{SessionID: f.orch.ID})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if slices.ContainsFunc(view.Auto, func(i stand.AutoItem) bool { return i.Kind == domain.StandAutoOrchestratorInput }) {
		t.Fatalf("auto = %+v, want no duplicate of the question card", view.Auto)
	}
}
