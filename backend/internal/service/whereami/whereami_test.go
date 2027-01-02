package whereami

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type fakeStore struct {
	enabled   bool
	visit     time.Time
	pending   int
	seen      bool
	saves     int
	items     []domain.StandItem
	hidden    map[string]bool
	noProject bool
}

func (f *fakeStore) GetAssistantSettings(context.Context) (domain.AssistantSettings, error) {
	return domain.AssistantSettings{Enabled: f.enabled}, nil
}
func (f *fakeStore) GetProjectVisit(context.Context, domain.ProjectID) (time.Time, int, bool, error) {
	return f.visit, f.pending, f.seen, nil
}
func (f *fakeStore) SaveProjectVisit(_ context.Context, _ domain.ProjectID, at time.Time, pending int) error {
	f.visit, f.pending, f.seen = at, pending, true
	f.saves++
	return nil
}
func (f *fakeStore) GetProject(context.Context, string) (domain.ProjectRecord, bool, error) {
	return domain.ProjectRecord{}, !f.noProject, nil
}

// Visible is the Stand list the owner sees, minus the cards whose chat ended.
func (f *fakeStore) Visible(context.Context) ([]domain.StandItem, error) {
	var out []domain.StandItem
	for _, it := range f.items {
		if !f.hidden[it.ID] {
			out = append(out, it)
		}
	}
	return out, nil
}

type fakeSessions []domain.Session

func (f fakeSessions) Recent(context.Context, domain.ProjectID) ([]domain.Session, error) {
	return f, nil
}

var now = time.Date(2027, 1, 10, 9, 0, 0, 0, time.Local)

func rig(away time.Duration) (*fakeStore, fakeSessions) {
	return &fakeStore{enabled: true, seen: true, visit: now.Add(-away)}, nil
}

func service(f *fakeStore, s fakeSessions) *Service {
	return New(f, f, s, func() time.Time { return now })
}

func visit(f *fakeStore, s fakeSessions, opened bool) (*Line, error) {
	return service(f, s).Visit(context.Background(), "p1", opened)
}

func card(id, title string, mods ...func(*domain.StandItem)) domain.StandItem {
	it := domain.StandItem{ProjectID: "p1", ID: id, Title: title, Group: domain.StandGroupYou, SessionID: "s1", Category: domain.StandCategoryDecide, CreatedAt: now.Add(-50 * time.Hour), UpdatedAt: now.Add(-50 * time.Hour)}
	for _, m := range mods {
		m(&it)
	}
	return it
}

func chat(id, name string, status domain.SessionStatus, ago time.Duration) domain.Session {
	return domain.Session{ID: domain.SessionID(id), ProjectID: "p1", DisplayName: name, Status: status, CreatedAt: now.Add(-ago)}
}

func TestShortAbsenceFirstVisitAndAssistantOffGiveNoLine(t *testing.T) {
	f, s := rig(2 * 24 * time.Hour)
	f.items = []domain.StandItem{card("c1", "Kies de doos")}
	if line, err := visit(f, s, true); err != nil || line != nil {
		t.Fatalf("two days away: %v %v", line, err)
	}
	f, s = rig(5 * 24 * time.Hour)
	f.seen = false
	f.items = []domain.StandItem{card("c1", "Kies de doos")}
	if line, _ := visit(f, s, true); line != nil || f.saves != 1 {
		t.Fatalf("a first visit has no line but is recorded: %v %d", line, f.saves)
	}
	f, s = rig(5 * 24 * time.Hour)
	f.enabled = false
	f.items = []domain.StandItem{card("c1", "Kies de doos")}
	if line, _ := visit(f, s, true); line != nil || f.saves != 0 {
		t.Fatalf("assistant off: no line, nothing recorded: %v %d", line, f.saves)
	}
}

func TestNoFactsNoLine(t *testing.T) {
	f, s := rig(5 * 24 * time.Hour)
	if line, err := visit(f, s, true); err != nil || line != nil {
		t.Fatalf("nothing to say: %v %v", line, err)
	}
}

func TestTheLineNamesTheLastWorkAndTheNextStepAndPointsAtTheCard(t *testing.T) {
	f, s := rig(12 * 24 * time.Hour)
	f.items = []domain.StandItem{
		card("old", "Nieuwe kassabon", func(i *domain.StandItem) {
			i.UpdatedAt = now.Add(-13 * 24 * time.Hour)
			i.AnsweredAt = now.Add(-13 * 24 * time.Hour)
		}),
		card("c2", "Kies de doos voor de webshop"),
	}
	line, err := visit(f, s, true)
	if err != nil || line == nil {
		t.Fatalf("line = %v %v", line, err)
	}
	if line.Days != 12 || line.Text != "Je was 12 dagen weg. Laatste werk: Nieuwe kassabon. Nu: beantwoord “Kies de doos voor de webshop”." {
		t.Fatalf("text = %q", line.Text)
	}
	if line.Target != (Target{Kind: "card", ProjectID: "p1", ID: "c2"}) {
		t.Fatalf("target = %+v", line.Target)
	}
}

func TestWithoutCardsTheLineNamesTheChatAndWhenItStopped(t *testing.T) {
	f, _ := rig(6 * 24 * time.Hour)
	s := fakeSessions{chat("w1", "Nieuwe kassabon", domain.StatusIdle, 4*24*time.Hour)}
	line, err := visit(f, s, true)
	if err != nil || line == nil {
		t.Fatalf("line = %v %v", line, err)
	}
	if !strings.Contains(line.Text, "Laatste werk: Nieuwe kassabon, 4 dagen geleden gestopt.") || strings.Contains(line.Text, "Nu:") {
		t.Fatalf("text = %q", line.Text)
	}
	if line.Target != (Target{Kind: "session", ProjectID: "p1", ID: "w1"}) {
		t.Fatalf("target = %+v", line.Target)
	}
}

func TestPullRequestsAreDescribedByChatNameNeverByNumberOrReportText(t *testing.T) {
	cases := map[domain.SessionStatus]string{
		domain.StatusMergeable: "Nu: “Nieuwe kassabon” is klaar om samen te voegen; jij beslist.",
		domain.StatusCIFailed:  "Nu: de tests van “Nieuwe kassabon” geven een fout.",
	}
	for status, want := range cases {
		f, _ := rig(5 * 24 * time.Hour)
		s := fakeSessions{chat("w1", "Nieuwe kassabon", status, 4*24*time.Hour)}
		line, err := visit(f, s, true)
		if err != nil || line == nil || !strings.Contains(line.Text, want) || strings.Contains(line.Text, "#") {
			t.Fatalf("%s: %v %v", status, line, err)
		}
		if line.Target.Kind != "session" || line.Target.ID != "w1" {
			t.Fatalf("%s: target = %+v", status, line.Target)
		}
	}
}

func TestAWaitingCardComesBeforeAPullRequestAndACardForLaterDoesNot(t *testing.T) {
	f, _ := rig(5 * 24 * time.Hour)
	s := fakeSessions{chat("w1", "Nieuwe kassabon", domain.StatusCIFailed, 4*24*time.Hour)}
	f.items = []domain.StandItem{card("c1", "Later kiezen", func(i *domain.StandItem) { i.Due = "2027-02-01" })}
	line, _ := visit(f, s, true)
	if line == nil || !strings.Contains(line.Text, "de tests van “Nieuwe kassabon” geven een fout") {
		t.Fatalf("a card set aside for later is no next step: %v", line)
	}
	f, _ = rig(5 * 24 * time.Hour)
	f.items = []domain.StandItem{card("c1", "Kies de doos"), card("c2", "Tweede vraag", func(i *domain.StandItem) { i.CreatedAt = now.Add(-10 * time.Hour) })}
	line, _ = visit(f, s, true)
	if line == nil || !strings.Contains(line.Text, "Nu: beantwoord “Kies de doos” (en nog 1).") || line.Target.ID != "c1" {
		t.Fatalf("line = %+v", line)
	}
}

func TestTheAppsOwnCardsAreNeverTheWork(t *testing.T) {
	f, s := rig(5 * 24 * time.Hour)
	f.items = []domain.StandItem{card("m", "Goedemorgen", func(i *domain.StandItem) { i.SessionID = "system" })}
	if line, _ := visit(f, s, true); line != nil {
		t.Fatalf("own card gave a line: %v", line)
	}
}

func TestOnlyAnOpenedProjectCountsAsAVisit(t *testing.T) {
	f, s := rig(8 * 24 * time.Hour)
	f.items = []domain.StandItem{card("c1", "Kies de doos")}
	if line, _ := visit(f, s, false); line != nil || f.saves != 0 {
		t.Fatalf("the app coming back on its own: no line, no visit: %v %d", line, f.saves)
	}
	if line, _ := visit(f, s, true); line == nil {
		t.Fatal("an opened project shows the line")
	}
}

func TestTheLineStaysUntilItIsClosed(t *testing.T) {
	f, s := rig(8 * 24 * time.Hour)
	f.items = []domain.StandItem{card("c1", "Kies de doos")}
	first, _ := visit(f, s, true)
	if first == nil || f.pending != 8 {
		t.Fatalf("first = %v pending = %d", first, f.pending)
	}
	// Opened again the same day, and looked at without an open: the same line.
	for _, opened := range []bool{true, false} {
		again, err := visit(f, s, opened)
		if err != nil || again == nil || again.Text != first.Text || again.Days != 8 {
			t.Fatalf("opened=%v again = %v %v", opened, again, err)
		}
	}
	if err := service(f, s).Close(context.Background(), "p1"); err != nil {
		t.Fatal(err)
	}
	if line, _ := visit(f, s, true); line != nil {
		t.Fatalf("a closed line does not come back: %v", line)
	}
}

func TestTheLineGoesAwayWhenNothingIsLeftToSay(t *testing.T) {
	f, s := rig(8 * 24 * time.Hour)
	f.items = []domain.StandItem{card("c1", "Kies de doos")}
	visit(f, s, true) //nolint:errcheck // the test reads the state below
	f.items = nil
	if line, _ := visit(f, s, true); line != nil || f.pending != 0 {
		t.Fatalf("line = %v pending = %d", line, f.pending)
	}
}

func TestTheLineNeverPointsAtACardTheOwnerCannotSee(t *testing.T) {
	f, s := rig(8 * 24 * time.Hour)
	f.items = []domain.StandItem{card("gone", "Kies de doos")}
	f.hidden = map[string]bool{"gone": true}
	if line, _ := visit(f, s, true); line != nil {
		t.Fatalf("a hidden card gave a line: %v", line)
	}
	f.items = append(f.items, card("seen", "Tweede vraag"))
	f.visit = now.Add(-8 * 24 * time.Hour)
	line, _ := visit(f, s, true)
	if line == nil || line.Target.ID != "seen" {
		t.Fatalf("line = %+v", line)
	}
}

func TestAnUnknownProjectGetsNothingAndIsNotRecorded(t *testing.T) {
	f, s := rig(8 * 24 * time.Hour)
	f.noProject = true
	f.items = []domain.StandItem{card("c1", "Kies de doos")}
	if line, _ := visit(f, s, true); line != nil || f.saves != 0 {
		t.Fatalf("line = %v saves = %d", line, f.saves)
	}
}

func TestTheLatestChatIsTheLastWorkBeforeAnyCard(t *testing.T) {
	f, _ := rig(8 * 24 * time.Hour)
	s := fakeSessions{chat("w1", "Nieuwe kassabon", domain.StatusIdle, 6*24*time.Hour)}
	f.items = []domain.StandItem{
		card("done", "Andere taak", func(i *domain.StandItem) { i.UpdatedAt = now.Add(-1 * time.Hour) }),
		card("ask", "Kies de doos"),
	}
	line, _ := visit(f, s, true)
	if line == nil || !strings.Contains(line.Text, "Laatste werk: Nieuwe kassabon, 6 dagen geleden gestopt.") {
		t.Fatalf("line = %+v", line)
	}
}

func TestAnInfoOrLaterCardIsNeverTheLastWork(t *testing.T) {
	f, s := rig(8 * 24 * time.Hour)
	f.items = []domain.StandItem{
		card("info", "De back-up is gelukt", func(i *domain.StandItem) { i.Category = domain.StandCategoryInfo }),
		card("later", "Volgende maand kijken", func(i *domain.StandItem) { i.Category = domain.StandCategoryLater; i.Due = "2099-01-01" }),
	}
	if line, _ := visit(f, s, true); line != nil {
		t.Fatalf("only info and later cards, no line expected: %v", line)
	}
	f.visit = now.Add(-8 * 24 * time.Hour)
	f.items = append(f.items, card("work", "Kies de doos", func(i *domain.StandItem) { i.Due = "2000-01-01" }))
	line, _ := visit(f, s, true)
	if line == nil || strings.Contains(line.Text, "back-up") || strings.Contains(line.Text, "Volgende maand") {
		t.Fatalf("line = %+v", line)
	}
}
