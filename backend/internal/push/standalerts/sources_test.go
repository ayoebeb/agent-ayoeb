package standalerts

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/notify"
)

type fakeStandStore struct{ items map[string]domain.StandItem }

func (s fakeStandStore) GetStandItem(_ context.Context, project domain.ProjectID, id string) (domain.StandItem, bool, error) {
	item, ok := s.items[string(project)+"/"+id]
	return item, ok, nil
}

func stored(items ...domain.StandItem) fakeStandStore {
	s := fakeStandStore{items: map[string]domain.StandItem{}}
	for _, item := range items {
		s.items[string(item.ProjectID)+"/"+item.ID] = item
	}
	return s
}

func standItem(id string, category domain.StandCategory, title string) domain.StandItem {
	return domain.StandItem{ProjectID: "p1", ID: id, Group: domain.StandGroupYou, Category: category, Title: title}
}

func TestOnlyNewItemsThatNeedTheOwnerAreOffered(t *testing.T) {
	cases := []struct {
		name    string
		item    domain.StandItem
		created bool
		want    int
	}{
		{"a new decision", standItem("a", domain.StandCategoryDecide, "Kies"), true, 1},
		{"a new test", standItem("a", domain.StandCategoryTest, "Probeer"), true, 1},
		{"a new thing to do", standItem("a", domain.StandCategoryDo, "Doe"), true, 1},
		{"an item for information", standItem("a", domain.StandCategoryInfo, "Fyi"), true, 0},
		{"an item set aside without a day", standItem("a", domain.StandCategoryLater, "Later"), true, 0},
		{"an edit of an open item", standItem("a", domain.StandCategoryDecide, "Kies"), false, 0},
		{"an item that waits on someone else", func() domain.StandItem {
			i := standItem("a", domain.StandCategoryDecide, "Kies")
			i.Group = domain.StandGroupOthers
			return i
		}(), true, 0},
		{"an item already answered", func() domain.StandItem {
			i := standItem("a", domain.StandCategoryDecide, "Kies")
			i.AnsweredAt = time.Now()
			return i
		}(), true, 0},
		{"an item with choices and no category is a decision", func() domain.StandItem {
			i := standItem("a", "", "Kies")
			i.Options = []domain.StandOption{{Label: "Ja"}}
			return i
		}(), true, 1},
		{"an item with no category and nothing to pick is information", standItem("a", "", "Fyi"), true, 0},
	}
	for _, c := range cases {
		r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
		NewStandWatcher(r.engine, stored(c.item)).ItemSet(c.item, c.created)
		r.clock.advance(DefaultWindow)
		if got := len(r.sender.messages()); got != c.want {
			t.Errorf("%s: %d messages, want %d", c.name, got, c.want)
		}
	}
}

func TestAnItemSetAgainAfterAnAnswerIsNewButAnEditIsNot(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	item := standItem("a", domain.StandCategoryDecide, "Kies")
	w := NewStandWatcher(r.engine, stored(item))
	w.ItemSet(item, true)
	r.clock.advance(DefaultWindow)
	w.ItemSet(item, false) // an edit
	r.clock.advance(time.Hour)
	if len(r.sender.messages()) != 1 {
		t.Fatal("an edit was sent")
	}
	w.ItemClosed("p1", "a")
	w.ItemSet(item, true) // set again after the answer
	r.clock.advance(DefaultWindow)
	if len(r.sender.messages()) != 2 {
		t.Fatal("an item set again after its answer was not sent")
	}
}

func TestTheSameQuestionAsCardAndNotificationIsOneMessage(t *testing.T) {
	hub := notify.NewHub()
	for _, firstCard := range []bool{true, false} {
		r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
		card := standItem(domain.StandQuestionID("ses1"), "", "Mag ik de migratie draaien?")
		w := NewStandWatcher(r.engine, stored(card))
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { r.engine.RunNotifications(ctx, hub); close(done) }()
		waitSubscribed(t, hub)

		record := domain.NotificationRecord{
			Type: domain.NotificationOrchestratorWaiting, SessionID: "ses1", ProjectID: "p1",
			SourceKey: domain.DeclaredWaitingSourceKeyPrefix + "ses1:1",
			Title:     "Bali POS: orchestrator is waiting for you", Body: "geheim pad C:\\Users\\x\\.ssh",
		}
		if firstCard {
			w.ItemSet(card, true)
			_ = hub.Publish(ctx, domain.NotificationEvent{Kind: domain.NotificationCreated, Record: record})
		} else {
			_ = hub.Publish(ctx, domain.NotificationEvent{Kind: domain.NotificationCreated, Record: record})
			w.ItemSet(card, true)
		}
		waitQueued(t, r)
		r.clock.advance(DefaultWindow)
		msgs := r.sender.messages()
		if len(msgs) != 1 || msgs[0].Body != "Mag ik de migratie draaien?" || msgs[0].Title != "Bali POS" {
			t.Fatalf("firstCard=%v: %+v", firstCard, msgs)
		}
		if msgs[0].Open != "?kaart=item&p=p1&i=waiting.ses1" {
			t.Fatalf("open %q", msgs[0].Open)
		}
		cancel()
		<-done
	}
}

func TestAnOrchestratorWaitingWithoutACardIsOfferedWithAFixedLine(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	hub := notify.NewHub()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go r.engine.RunNotifications(ctx, hub)
	waitSubscribed(t, hub)
	_ = hub.Publish(ctx, domain.NotificationEvent{Kind: domain.NotificationCreated, Record: domain.NotificationRecord{
		Type: domain.NotificationOrchestratorWaiting, SessionID: "ses1", ProjectID: "p1", SourceKey: "orchestrator_waiting:ses1:99",
		Title: "Bali POS: orchestrator is waiting for you", Body: "Run rm -rf /secret? token=abc123",
	}})
	waitQueued(t, r)
	r.clock.advance(DefaultWindow)
	msgs := r.sender.messages()
	if len(msgs) != 1 || msgs[0].Title != "Bali POS" || msgs[0].Body != orchestratorWaitsLine {
		t.Fatalf("%+v", msgs)
	}
	if strings.Contains(msgs[0].Body+msgs[0].Title+msgs[0].Open, "abc123") {
		t.Fatal("the notification's own text reached the phone")
	}
	if msgs[0].Open != "?kaart=orchestrator_input&p=p1&i=ses1" {
		t.Fatalf("open %q", msgs[0].Open)
	}
}

func TestAParkedAutopilotItemIsOfferedButNeverItsText(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	hub := notify.NewHub()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go r.engine.RunNotifications(ctx, hub)
	waitSubscribed(t, hub)
	_ = hub.Publish(ctx, domain.NotificationEvent{Kind: domain.NotificationCreated, Record: domain.NotificationRecord{
		Type: domain.NotificationAutopilotParked, SessionID: "ses1", ProjectID: "p1", SourceKey: domain.AutopilotParkedSourceKeyPrefix + "evt_9",
		Title: "x: Autopilot parked an item for you", Body: "Mail from boss@example.org: password is hunter2",
	}})
	waitQueued(t, r)
	r.clock.advance(DefaultWindow)
	msgs := r.sender.messages()
	if len(msgs) != 1 || msgs[0].Body != autopilotParkedLine || msgs[0].Open != "?kaart=autopilot_parked&p=p1&i=evt_9" {
		t.Fatalf("%+v", msgs)
	}
	if strings.Contains(msgs[0].Title+msgs[0].Body, "hunter2") {
		t.Fatal("the notification's text reached the phone")
	}
}

func TestOtherNotificationsAndRemindersAreSilent(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	hub := notify.NewHub()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go r.engine.RunNotifications(ctx, hub)
	waitSubscribed(t, hub)
	for _, typ := range []domain.NotificationType{domain.NotificationNeedsInput, domain.NotificationReadyToMerge, domain.NotificationPRMerged,
		domain.NotificationReviewCompleted, domain.NotificationUsageLimit, domain.NotificationLowDisk} {
		_ = hub.Publish(ctx, domain.NotificationEvent{Kind: domain.NotificationCreated, Record: domain.NotificationRecord{Type: typ, SessionID: "s", ProjectID: "p1"}})
	}
	// The single reminder of a wait is not a second message.
	_ = hub.Publish(ctx, domain.NotificationEvent{Kind: domain.NotificationReminder, Record: domain.NotificationRecord{
		Type: domain.NotificationOrchestratorWaiting, SessionID: "s", ProjectID: "p1", SourceKey: "orchestrator_waiting:s:1"}})
	time.Sleep(50 * time.Millisecond) // let the runner read them
	r.clock.advance(DefaultWindow)
	if len(r.sender.messages()) != 0 {
		t.Fatalf("%+v", r.sender.messages())
	}
}

func TestAResolvedWaitIsTakenBackAndAnswersClearTheKey(t *testing.T) {
	r := newRig(t, midday, phoneSub(amsterdam, "23:00", "07:30"))
	hub := notify.NewHub()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go r.engine.RunNotifications(ctx, hub)
	waitSubscribed(t, hub)
	rec := domain.NotificationRecord{Type: domain.NotificationOrchestratorWaiting, SessionID: "ses1", ProjectID: "p1", SourceKey: "orchestrator_waiting:ses1:1"}
	_ = hub.Publish(ctx, domain.NotificationEvent{Kind: domain.NotificationCreated, Record: rec})
	waitQueued(t, r)
	_ = hub.Publish(ctx, domain.NotificationEvent{Kind: domain.NotificationResolved, Record: rec})
	time.Sleep(50 * time.Millisecond)
	r.clock.advance(DefaultWindow)
	if len(r.sender.messages()) != 0 {
		t.Fatal("a wait that was resolved before the window ended was sent")
	}
	// A later wait of the same orchestrator is new.
	rec.SourceKey = "orchestrator_waiting:ses1:2"
	_ = hub.Publish(ctx, domain.NotificationEvent{Kind: domain.NotificationCreated, Record: rec})
	waitQueued(t, r)
	r.clock.advance(DefaultWindow)
	if len(r.sender.messages()) != 1 {
		t.Fatal("a new wait was not sent")
	}
}

func TestDueItemsSetBeforeTheDaemonStartedAreScheduledOnce(t *testing.T) {
	r := newRig(t, time.Date(2027, 1, 12, 12, 0, 0, 0, time.UTC), phoneSub(amsterdam, "23:00", "07:30"))
	later := standItem("a", domain.StandCategoryLater, "Domein verlengen")
	later.Due = "2027-01-14"
	answered := standItem("b", domain.StandCategoryLater, "Klaar")
	answered.Due = "2027-01-14"
	answered.AnsweredAt = time.Now()
	decide := standItem("c", domain.StandCategoryDecide, "Kies")
	w := NewStandWatcher(r.engine, stored(later, answered, decide))
	w.Rehydrate([]domain.StandItem{later, answered, decide})
	if r.clock.pending() != 1 {
		t.Fatalf("%d timers, want the one due day", r.clock.pending())
	}
	r.clock.advance(5 * 24 * time.Hour)
	if msgs := r.sender.messages(); len(msgs) != 1 || msgs[0].Body != "Domein verlengen" {
		t.Fatalf("%+v", msgs)
	}
}

func waitSubscribed(t *testing.T, hub *notify.Hub) {
	t.Helper()
	// Publish drops events nobody listens to; give the runner a moment to subscribe.
	time.Sleep(50 * time.Millisecond)
}

// waitQueued waits until the runner has handled what was published.
func waitQueued(t *testing.T, r *rig) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if r.clock.pending() > 0 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	// Nothing queued is a valid outcome for tests that expect silence; the caller checks.
}
