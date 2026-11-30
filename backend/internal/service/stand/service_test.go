package stand_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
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

func (f *fakeReplies) UserReplied(_ context.Context, id domain.SessionID) {
	f.replied = append(f.replied, id)
}

func (f *fakeReplies) UserRepliedText(_ context.Context, id domain.SessionID, text string) {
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
	if _, err := f.svc.Answer(ctx, "mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption, Option: 0}); err != nil {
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
			ctx := context.Background()
			stored, _ := f.set(merge())
			tc.in.SeenUpdatedAt = stored.UpdatedAt

			item, err := f.svc.Answer(ctx, "mer", "merge-42", tc.in)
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
			_, err = f.svc.Answer(ctx, "mer", "merge-42", tc.in)
			wantCode(t, err, "STAND_ITEM_ANSWERED")
			if len(f.sessions.sent) != 1 {
				t.Fatalf("sent twice: %+v", f.sessions.sent)
			}
		})
	}
}

func TestAnswerRefusesAChangedItemAndUnknownOptions(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	stored, _ := f.set(merge())
	f.now = f.now.Add(time.Minute)
	changed := merge()
	changed.Options = []domain.StandOption{{Label: "Delete the branch"}}
	changed.Confirm = true
	f.set(changed)

	_, err := f.svc.Answer(ctx, "mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption, Option: 0, SeenUpdatedAt: stored.UpdatedAt})
	wantCode(t, err, "STAND_ITEM_CHANGED")
	_, err = f.svc.Answer(ctx, "mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerOption, Option: 3})
	wantCode(t, err, "STAND_OPTION_UNKNOWN")
	_, err = f.svc.Answer(ctx, "mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerText, Text: "  "})
	wantCode(t, err, "STAND_ANSWER_REQUIRED")
	_, err = f.svc.Answer(ctx, "mer", "nope", stand.AnswerInput{Kind: stand.AnswerDone})
	wantCode(t, err, "STAND_ITEM_NOT_FOUND")
	if len(f.sessions.sent) != 0 {
		t.Fatalf("sent = %+v, want nothing", f.sessions.sent)
	}
}

func TestAnswerThatCannotBeDeliveredStaysOpen(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.set(merge())
	f.sessions.sendErr = errors.New("agent is gone")
	if _, err := f.svc.Answer(ctx, "mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err == nil {
		t.Fatal("want the send error")
	}
	if got := f.items(); len(got) != 1 || got[0].Answered() {
		t.Fatalf("items = %+v, want it still open", got)
	}
	if len(f.replies.replied) != 0 {
		t.Fatalf("replied = %v, want the wait left open", f.replies.replied)
	}
}

func TestAnswerClosesTheWaitOnlyWhenNothingElseWaits(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.set(merge())
	other := merge()
	other.ID, other.Title = "token", "Add the token"
	f.set(other)

	if _, err := f.svc.Answer(ctx, "mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
		t.Fatalf("answer: %v", err)
	}
	if len(f.replies.replied) != 0 {
		t.Fatalf("replied = %v, want the wait open while an item still waits", f.replies.replied)
	}
	if _, err := f.svc.Answer(ctx, "mer", "token", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
		t.Fatalf("answer: %v", err)
	}
	if !slices.Equal(f.replies.replied, []domain.SessionID{f.orch.ID}) {
		t.Fatalf("replied = %v", f.replies.replied)
	}
}

func TestAnsweredItemsExpireAndItemsPassToTheNextOrchestrator(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.set(merge())
	token := merge()
	token.ID = "token"
	f.set(token)
	if _, err := f.svc.Answer(ctx, "mer", "token", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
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
	_, err := f.svc.Answer(ctx, "mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone})
	wantCode(t, err, "STAND_NO_ORCHESTRATOR")

	next := f.session("mer", domain.KindOrchestrator)
	if got := f.items(); len(got) != 1 || got[0].SessionID != next.ID {
		t.Fatalf("items = %+v, want them passed to %s", got, next.ID)
	}
	if _, err := f.svc.Answer(ctx, "mer", "merge-42", stand.AnswerInput{Kind: stand.AnswerDone}); err != nil {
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
	if _, err := f.svc.Answer(ctx, "mer", domain.StandWaitingItemID, stand.AnswerInput{Kind: stand.AnswerText, Text: "Yes"}); err != nil {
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
