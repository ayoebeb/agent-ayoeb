package morning

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

type fakeStore struct {
	settings domain.AssistantSettings
	morning  domain.AssistantMorning
	items    []domain.StandItem
}

func (f *fakeStore) GetAssistantSettings(context.Context) (domain.AssistantSettings, error) {
	return f.settings, nil
}
func (f *fakeStore) GetAssistantMorning(context.Context) (domain.AssistantMorning, error) {
	return f.morning, nil
}
func (f *fakeStore) SaveAssistantMorning(_ context.Context, m domain.AssistantMorning) error {
	f.morning = m
	return nil
}
func (f *fakeStore) ListStandItems(context.Context) ([]domain.StandItem, error) { return f.items, nil }

type fakeStand struct {
	store                     *fakeStore
	hidden                    map[string]bool // cards the Stand does not show (their chat ended)
	dismissedRevisionsRefused []string
	cards                     map[string]stand.SystemInput
	sets                      int
	removed                   []string
	dismissed                 []string
}

// Visible is the list the owner sees.
func (f *fakeStand) Visible(context.Context) ([]domain.StandItem, error) {
	var out []domain.StandItem
	for _, it := range f.store.items {
		if !f.hidden[it.ID] {
			out = append(out, it)
		}
	}
	return out, nil
}

func newFakeStand() *fakeStand {
	return &fakeStand{cards: map[string]stand.SystemInput{}, hidden: map[string]bool{}}
}

func (f *fakeStand) SetSystem(_ context.Context, in stand.SystemInput) (domain.StandItem, stand.SetOutcome, error) {
	f.cards[in.ID] = in
	f.sets++
	return domain.StandItem{}, "", nil
}
func (f *fakeStand) RemoveNotice(_ context.Context, id string) error {
	delete(f.cards, id)
	f.removed = append(f.removed, id)
	return nil
}
func (f *fakeStand) Dismiss(_ context.Context, project domain.ProjectID, id, revision string) error {
	for _, r := range f.dismissedRevisionsRefused {
		if r == revision {
			return errors.New("the card changed")
		}
	}
	f.dismissed = append(f.dismissed, string(project)+"/"+id+"@"+revision)
	return nil
}

type fakeMail struct {
	on   bool
	kept []domain.MailKept
}

func (m fakeMail) Connected(context.Context) bool { return m.on }
func (m fakeMail) KeptUpdates(context.Context, time.Time) ([]domain.MailKept, error) {
	return m.kept, nil
}

type rig struct {
	t      *testing.T
	store  *fakeStore
	stand  *fakeStand
	mail   *fakeMail
	now    time.Time
	notes  []string
	svc    *Service
	notify bool
}

// monday is a Monday morning, local time: 2027-01-04.
func at(day, hour, minute int) time.Time {
	return time.Date(2027, 1, day, hour, minute, 0, 0, time.Local)
}

func newRig(t *testing.T) *rig {
	r := &rig{t: t, store: &fakeStore{settings: domain.AssistantSettings{Enabled: true}, morning: domain.AssistantMorning{Time: "08:00"}}, stand: newFakeStand(), mail: &fakeMail{}, now: at(5, 8, 1), notify: true}
	r.stand.store = r.store
	r.build()
	return r
}

func (r *rig) build() {
	r.svc = New(Deps{Store: r.store, Stand: r.stand, Mail: r.mail,
		Notify: func(key, title string, report func(bool)) {
			r.notes = append(r.notes, key+"|"+title)
			report(r.notify)
		},
		ProjectName: func(_ context.Context, id domain.ProjectID) string { return "Proj-" + string(id) },
		Clock:       func() time.Time { return r.now }})
}

func (r *rig) tick() { r.svc.Tick(context.Background()) }

func (r *rig) wait(id string, created time.Time, mods ...func(*domain.StandItem)) {
	it := domain.StandItem{ProjectID: "p1", ID: id, Title: "Vraag " + id, Group: domain.StandGroupYou, SessionID: "s1", Category: domain.StandCategoryDecide, CreatedAt: created, UpdatedAt: created, Revision: "r-" + id}
	for _, m := range mods {
		m(&it)
	}
	r.store.items = append(r.store.items, it)
}

func (r *rig) card() stand.SystemInput { return r.stand.cards[CardID] }

func labels(in stand.SystemInput) []string {
	var out []string
	for _, o := range in.Options {
		out = append(out, o.Label)
	}
	return out
}

func TestNothingToSayMakesNoCardAndNoMessage(t *testing.T) {
	r := newRig(t)
	r.stand.cards[CardID] = stand.SystemInput{ID: CardID} // yesterday's card
	r.tick()
	if _, ok := r.stand.cards[CardID]; ok || r.stand.sets != 0 || len(r.notes) != 0 {
		t.Fatalf("an empty morning must leave no card and no message: cards=%v sets=%d notes=%v", r.stand.cards, r.stand.sets, r.notes)
	}
}

func TestMoreThanThreeThingsShowThree(t *testing.T) {
	r := newRig(t)
	for i := 0; i < 5; i++ {
		r.wait(fmt.Sprintf("a%d", i), at(1, 10, i))
	}
	r.tick()
	c := r.card()
	if c.Category != domain.StandCategoryInfo {
		t.Fatalf("the morning card is information, got %q", c.Category)
	}
	opens := 0
	for _, o := range c.Options {
		if o.OpenItem != "" {
			opens++
			if o.OpenProject != "p1" {
				t.Fatalf("a line opens its own card, got project %q", o.OpenProject)
			}
		}
	}
	if opens != 3 {
		t.Fatalf("at most 3 lines, got %d: %v", opens, labels(c))
	}
	got := labels(c)
	if got[len(got)-2] != WalkThrough || got[len(got)-1] != LessOfThis {
		t.Fatalf("the card ends with the deck button and 'Minder hiervan', got %v", got)
	}
	if !c.Options[len(c.Options)-2].Deck {
		t.Fatal("'Loop ze door' starts the deck")
	}
	if len(r.notes) != 1 || !strings.Contains(r.notes[0], "5 dingen wachten op je") {
		t.Fatalf("one calm notice that says why, got %v", r.notes)
	}
}

func TestTheOnesDueTodayComeFirstThenTheOldest(t *testing.T) {
	r := newRig(t)
	r.wait("old", at(1, 9, 0))
	r.wait("older", at(1, 8, 0))
	r.wait("later-today", at(3, 9, 0), func(i *domain.StandItem) { i.Category = domain.StandCategoryLater; i.Due = "2027-01-05" })
	r.wait("later-tomorrow", at(1, 7, 0), func(i *domain.StandItem) { i.Category = domain.StandCategoryLater; i.Due = "2027-01-06" })
	r.wait("future-do", at(1, 6, 0), func(i *domain.StandItem) { i.Category = domain.StandCategoryDo; i.Due = "2027-02-01" })
	r.wait("answered", at(1, 5, 0), func(i *domain.StandItem) { i.AnsweredAt = at(2, 0, 0) })
	r.wait("others", at(1, 5, 0), func(i *domain.StandItem) { i.Group = domain.StandGroupOthers })
	r.wait("info", at(1, 5, 0), func(i *domain.StandItem) { i.Category = domain.StandCategoryInfo })
	r.wait("mine", at(1, 5, 0), func(i *domain.StandItem) { i.SessionID = "system" })
	r.tick()
	var ids []string
	for _, o := range r.card().Options {
		if o.OpenItem != "" {
			ids = append(ids, o.OpenItem)
		}
	}
	want := []string{"later-today", "older", "old"}
	if strings.Join(ids, ",") != strings.Join(want, ",") {
		t.Fatalf("lines = %v, want %v", ids, want)
	}
}

func TestOnlyOnceADayEvenAfterARestart(t *testing.T) {
	r := newRig(t)
	r.wait("a", at(1, 9, 0))
	r.tick()
	r.tick()
	r.now = at(5, 8, 5)
	r.build() // a restart: new service, same stored state
	r.tick()
	if r.stand.sets != 1 || len(r.notes) != 1 {
		t.Fatalf("once a day: sets=%d notes=%v", r.stand.sets, r.notes)
	}
	r.now = at(6, 8, 0)
	r.tick()
	if r.stand.sets != 2 {
		t.Fatalf("the next day brings the next card, sets=%d", r.stand.sets)
	}
}

func TestAComputerThatWasOffAtTheSetTimeGivesItOnWakeBeforeNoonOnly(t *testing.T) {
	r := newRig(t)
	r.wait("a", at(1, 9, 0))
	r.now = at(5, 7, 59)
	r.tick()
	if r.stand.sets != 0 {
		t.Fatal("not before the set time")
	}
	r.now = at(5, 11, 40)
	r.tick()
	if r.stand.sets != 1 {
		t.Fatal("woke at 11:40: the card comes")
	}
	r2 := newRig(t)
	r2.wait("a", at(1, 9, 0))
	r2.now = at(5, 12, 30)
	r2.tick()
	if r2.stand.sets != 0 || len(r2.notes) != 0 {
		t.Fatal("woke after noon: that morning is skipped")
	}
}

func TestOffSwitchesAndAssistantOff(t *testing.T) {
	for name, set := range map[string]func(*rig){
		"assistant off": func(r *rig) { r.store.settings.Enabled = false },
		"time empty":    func(r *rig) { r.store.morning.Time = "" },
		"stopped":       func(r *rig) { r.store.morning.Level = domain.MorningStopped },
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			r.wait("a", at(1, 9, 0))
			set(r)
			r.tick()
			if r.stand.sets != 0 || len(r.notes) != 0 {
				t.Fatalf("nothing may come: sets=%d notes=%v", r.stand.sets, r.notes)
			}
		})
	}
}

func TestLessOfThisGoesDownStepByStepAndSettingsTakesItBack(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	item := domain.StandItem{ProjectID: domain.AssistantProjectID, ID: CardID}
	r.svc.SystemAnswered(ctx, item, LessOfThis)
	if r.store.morning.Level != domain.MorningEveryOtherDay {
		t.Fatalf("first press: every other day, got %d", r.store.morning.Level)
	}
	// Every other day: a day after the last card stays quiet, two days later it comes.
	r.wait("a", at(1, 9, 0))
	r.store.morning.LastDay = "2027-01-04"
	r.tick()
	if r.stand.sets != 0 {
		t.Fatal("every other day: the day after a card stays quiet")
	}
	r.now = at(6, 8, 1)
	r.tick()
	if r.stand.sets != 1 {
		t.Fatal("every other day: two days after, it comes")
	}
	r.svc.SystemAnswered(ctx, item, LessOfThis)
	r.svc.SystemAnswered(ctx, item, LessOfThis)
	if r.store.morning.Level != domain.MorningStopped {
		t.Fatalf("it stops, and stays stopped, got %d", r.store.morning.Level)
	}
	s, err := r.svc.Update(ctx, nil, ptr(domain.MorningEveryDay))
	if err != nil || s.Level != domain.MorningEveryDay {
		t.Fatalf("settings gives every day back: %v %v", s, err)
	}
	r.now = at(7, 8, 1)
	r.tick()
	if r.stand.sets != 2 {
		t.Fatal("after undoing it, the card comes again")
	}
}

func ptr[T any](v T) *T { return &v }

func TestSettingsRefuseWhatIsNotATimeOrALevel(t *testing.T) {
	r := newRig(t)
	for _, bad := range []string{"8", "25:00", "morgen"} {
		if _, err := r.svc.Update(context.Background(), &bad, nil); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%q must be refused, got %v", bad, err)
		}
	}
	if _, err := r.svc.Update(context.Background(), nil, ptr(7)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a level 7 must be refused, got %v", err)
	}
	empty := ""
	if s, err := r.svc.Update(context.Background(), &empty, nil); err != nil || s.Time != "" {
		t.Fatalf("empty turns it off: %v %v", s, err)
	}
}

func TestTheCalmCounterStopsTheNoticeAtThree(t *testing.T) {
	r := newRig(t)
	r.wait("a", at(1, 9, 0))
	r.store.morning.NoticesDay, r.store.morning.NoticesCount = "2027-01-05", 3
	r.tick()
	if r.stand.sets != 1 || len(r.notes) != 0 {
		t.Fatalf("the card is put, the notice is not: sets=%d notes=%v", r.stand.sets, r.notes)
	}
}

func TestNoPhoneMeansNoCountedNotice(t *testing.T) {
	r := newRig(t)
	r.notify = false
	r.wait("a", at(1, 9, 0))
	r.tick()
	if r.store.morning.NoticesCount != 0 {
		t.Fatalf("a notice nobody got is not counted, got %d", r.store.morning.NoticesCount)
	}
}

func TestMailLinesOnlyWhenMailIsOnSenderOnlyNoCodesNoBank(t *testing.T) {
	r := newRig(t)
	r.mail.kept = []domain.MailKept{
		{Sender: "Shop <orders@example.org>", Subject: "Uw bestelling 1234 is verzonden"},
		{Sender: "Shop <orders@example.org>", Subject: "Factuur"},
		{Sender: "Bank <service@example.org>", Subject: "Uw afschrift"},
		{Sender: "Login <no-reply@example.org>", Subject: "Uw verificatiecode is 123456"},
		{Sender: "Post <track@example.org>", Subject: "Pakket onderweg"},
	}
	r.tick()
	if r.stand.sets != 0 {
		t.Fatal("mail off: no mail part, and with nothing else no card")
	}
	r.mail.on = true
	r.now = at(5, 8, 2)
	r.store.morning.LastDay = ""
	r.tick()
	c := r.card()
	if c.ID == "" {
		t.Fatal("mail on: a card with the mail part")
	}
	if strings.Contains(c.Detail, "bestelling") || strings.Contains(c.Detail, "Factuur") || strings.Contains(c.Detail, "1234") {
		t.Fatalf("the subject stays out of the card: %q", c.Detail)
	}
	if strings.Contains(c.Detail, "service@example.org") || strings.Contains(c.Detail, "no-reply@example.org") {
		t.Fatalf("bank mail and codes stay out: %q", c.Detail)
	}
	if strings.Count(c.Detail, "orders@example.org") != 1 || !strings.Contains(c.Detail, "track@example.org") {
		t.Fatalf("each sender once: %q", c.Detail)
	}
	for _, o := range c.Options {
		if o.Deck {
			t.Fatal("no deck button when no card waits")
		}
	}
	if !strings.Contains(r.notes[0], "post") {
		t.Fatalf("the notice says why, got %v", r.notes)
	}
}

func cleanupSetup(r *rig) {
	old := at(1, 9, 0).AddDate(0, 0, -30)
	r.wait("done1", old, func(i *domain.StandItem) { i.AnsweredAt = old.Add(time.Hour) })
	r.wait("done2", old, func(i *domain.StandItem) { i.AnsweredAt = old.Add(time.Hour) })
	r.wait("info1", old, func(i *domain.StandItem) { i.Category = domain.StandCategoryInfo })
	r.wait("fresh", at(3, 9, 0), func(i *domain.StandItem) { i.AnsweredAt = at(3, 10, 0) })
	r.wait("waiting", old)
	r.wait("futuredo", old, func(i *domain.StandItem) {
		i.Category = domain.StandCategoryDo
		i.Due = "2027-03-01"
		i.AnsweredAt = old.Add(time.Hour)
	})
}

func TestWeeklyCleanupOnlyOnMondayAndOnlyOldFinishedCards(t *testing.T) {
	r := newRig(t)
	cleanupSetup(r)
	r.now = at(5, 8, 1) // Tuesday
	r.tick()
	if _, ok := r.stand.cards[CleanupCardID]; ok {
		t.Fatal("not on a Tuesday")
	}
	r.now, r.notes = at(4, 8, 1), nil // Monday
	r.tick()
	c, ok := r.stand.cards[CleanupCardID]
	if !ok {
		t.Fatal("Monday brings the proposal")
	}
	for _, id := range []string{"done1", "done2", "info1"} {
		if !strings.Contains(c.Detail, "Vraag "+id) {
			t.Fatalf("%s should be listed: %q", id, c.Detail)
		}
	}
	for _, id := range []string{"fresh", "waiting", "futuredo"} {
		if strings.Contains(c.Detail, "Vraag "+id) {
			t.Fatalf("%s must not be listed: %q", id, c.Detail)
		}
	}
	if got := labels(c); len(got) != 2 || got[0] != CleanupYes {
		t.Fatalf("a yes and a no, got %v", got)
	}
	if len(r.notes) != 1 || !strings.HasPrefix(r.notes[len(r.notes)-1], "morning:2027-01-04|") {
		t.Fatalf("only the morning notice, none for the weekly card, got %v", r.notes)
	}
	if len(r.stand.dismissed) != 0 {
		t.Fatal("nothing goes before the owner says yes")
	}
}

func TestCleanupDismissesOnlyTheVersionThatWasShownAndOnlyOnYes(t *testing.T) {
	r := newRig(t)
	cleanupSetup(r)
	r.now = at(4, 8, 1)
	r.tick()
	ctx := context.Background()
	card := domain.StandItem{ProjectID: domain.AssistantProjectID, ID: CleanupCardID}
	r.svc.SystemAnswered(ctx, card, CleanupNo)
	if len(r.stand.dismissed) != 0 {
		t.Fatal("no means nothing is dismissed")
	}
	r2 := newRig(t)
	cleanupSetup(r2)
	r2.now = at(4, 8, 1)
	r2.tick()
	r2.stand.dismissedRevisionsRefused = []string{"r-done2"} // changed meanwhile: Dismiss refuses
	r2.svc.SystemAnswered(ctx, card, CleanupYes)
	if len(r2.stand.dismissed) != 2 {
		t.Fatalf("done1 and info1 go, done2 stays: %v", r2.stand.dismissed)
	}
	for _, d := range r2.stand.dismissed {
		if !strings.Contains(d, "@r-") {
			t.Fatalf("every dismissal names the shown revision: %v", d)
		}
	}
	if len(r2.store.morning.Cleanup) != 0 {
		t.Fatal("the shown list is forgotten after the answer")
	}
	r2.svc.SystemAnswered(ctx, card, CleanupYes)
	if len(r2.stand.dismissed) != 2 {
		t.Fatal("a second yes dismisses nothing more")
	}
}

func TestTheNoticeAndTheCardSayTheRealTotal(t *testing.T) {
	r := newRig(t)
	for i := 0; i < 5; i++ {
		r.wait(fmt.Sprintf("a%d", i), at(1, 10, i))
	}
	r.tick()
	if !strings.Contains(r.card().Detail, "En nog 2 andere.") {
		t.Fatalf("the card says how many more there are: %q", r.card().Detail)
	}
	if len(r.notes) != 1 || !strings.Contains(r.notes[0], "5 dingen wachten op je") {
		t.Fatalf("the notice counts all of them: %v", r.notes)
	}
	if r.store.morning.NoticesCount != 1 {
		t.Fatalf("a delivered notice is counted, got %d", r.store.morning.NoticesCount)
	}
	r2 := newRig(t)
	r2.wait("a", at(1, 10, 0))
	r2.tick()
	if strings.Contains(r2.card().Detail, "En nog") {
		t.Fatalf("nothing more to say: %q", r2.card().Detail)
	}
}

func TestACardTitledLikeAButtonGetsNoLine(t *testing.T) {
	r := newRig(t)
	r.wait("x", at(1, 9, 0), func(i *domain.StandItem) { i.Title = "Minder hiervan" })
	r.wait("y", at(1, 9, 1), func(i *domain.StandItem) { i.Title = "loop ze door" })
	r.tick()
	if r.stand.sets != 0 {
		t.Fatalf("with only such cards there is nothing to say: %v", labels(r.card()))
	}
}

func TestCardsTheStandHidesAreNotCountedNorShown(t *testing.T) {
	r := newRig(t)
	r.wait("a", at(3, 9, 0))
	r.wait("b", at(3, 9, 1))
	r.wait("ended1", at(3, 9, 2))
	r.wait("ended2", at(3, 9, 3))
	r.stand.hidden["ended1"], r.stand.hidden["ended2"] = true, true
	r.tick()
	if len(r.notes) != 1 || !strings.Contains(r.notes[0], "2 dingen") {
		t.Fatalf("the notice counts only what the owner sees: %v", r.notes)
	}
	for _, l := range labels(r.card()) {
		if strings.Contains(l, "ended") {
			t.Fatalf("a line points at a hidden card: %q", l)
		}
	}
}

func TestNothingVisibleMeansNoCard(t *testing.T) {
	r := newRig(t)
	r.wait("ended1", at(3, 9, 0))
	r.stand.hidden["ended1"] = true
	r.tick()
	if len(r.stand.cards) != 0 || len(r.notes) != 0 {
		t.Fatalf("a card or notice for nothing visible: %v %v", r.stand.cards, r.notes)
	}
}

func TestTheMondayCleanupOnlyOffersCardsTheOwnerCanSee(t *testing.T) {
	r := newRig(t)
	r.now = at(4, 8, 1) // Monday
	r.build()
	old := func(i *domain.StandItem) {
		i.Category = domain.StandCategoryInfo
		i.UpdatedAt = at(4, 8, 0).Add(-20 * 24 * time.Hour)
	}
	r.wait("seen", at(4, 8, 0).Add(-20*24*time.Hour), old)
	r.wait("hidden", at(4, 8, 0).Add(-21*24*time.Hour), old)
	r.stand.hidden["hidden"] = true
	r.tick()
	in, ok := r.stand.cards[CleanupCardID]
	if !ok || strings.Contains(in.Detail, "Vraag hidden") || !strings.Contains(in.Detail, "Vraag seen") {
		t.Fatalf("cleanup card = %+v", in)
	}
}

func TestASaveFromAnOlderReadDoesNotTakeTheNoticeCountBack(t *testing.T) {
	r := newRig(t)
	r.store.morning.NoticesDay, r.store.morning.NoticesCount = dayOf(r.now), 2
	stale := r.store.morning
	stale.NoticesCount = 0 // read before the notice counted itself
	stale.Time = "07:30"
	if err := r.svc.save(context.Background(), stale); err != nil {
		t.Fatal(err)
	}
	if r.store.morning.NoticesCount != 2 || r.store.morning.Time != "07:30" {
		t.Fatalf("state = %+v", r.store.morning)
	}
}
