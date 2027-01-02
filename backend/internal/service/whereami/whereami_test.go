package whereami

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type fakeStore struct {
	enabled bool
	visit   time.Time
	seen    bool
	saved   []time.Time
	reports []domain.ReportRecord
	items   []domain.StandItem
}

func (f *fakeStore) GetAssistantSettings(context.Context) (domain.AssistantSettings, error) {
	return domain.AssistantSettings{Enabled: f.enabled}, nil
}
func (f *fakeStore) GetProjectVisit(context.Context, domain.ProjectID) (time.Time, bool, error) {
	return f.visit, f.seen, nil
}
func (f *fakeStore) SaveProjectVisit(_ context.Context, _ domain.ProjectID, at time.Time) error {
	f.saved = append(f.saved, at)
	return nil
}
func (f *fakeStore) ListReportsByProject(context.Context, domain.ProjectID) ([]domain.ReportRecord, error) {
	return f.reports, nil
}
func (f *fakeStore) ListStandItems(context.Context) ([]domain.StandItem, error) { return f.items, nil }

type fakeSessions []domain.Session

func (f fakeSessions) Recent(context.Context, domain.ProjectID) ([]domain.Session, error) {
	return f, nil
}

var now = time.Date(2027, 1, 10, 9, 0, 0, 0, time.Local)

func rig(away time.Duration) (*fakeStore, fakeSessions) {
	return &fakeStore{enabled: true, seen: true, visit: now.Add(-away)}, nil
}

func visit(f *fakeStore, s fakeSessions) (*Line, error) {
	return New(f, s, func() time.Time { return now }).Visit(context.Background(), "p1")
}

func report(state domain.ReportState, note string, ago time.Duration) domain.ReportRecord {
	return domain.ReportRecord{ID: "r", SessionID: "s1", ProjectID: "p1", State: state, Note: note, CreatedAt: now.Add(-ago)}
}

func card(id, title string, mods ...func(*domain.StandItem)) domain.StandItem {
	it := domain.StandItem{ProjectID: "p1", ID: id, Title: title, Group: domain.StandGroupYou, SessionID: "s1", Category: domain.StandCategoryDecide, CreatedAt: now.Add(-50 * time.Hour)}
	for _, m := range mods {
		m(&it)
	}
	return it
}

func TestShortAbsenceFirstVisitAndAssistantOffGiveNoLine(t *testing.T) {
	f, s := rig(2*24*time.Hour + 23*time.Hour)
	f.reports = []domain.ReportRecord{report(domain.ReportCheckpoint, "Parser klaar.", 80*time.Hour)}
	if line, _ := visit(f, s); line != nil {
		t.Fatalf("under three days: no line, got %v", line)
	}
	if len(f.saved) != 1 {
		t.Fatal("the visit is recorded even when there is no line")
	}
	first, s := rig(0)
	first.seen = false
	first.reports = f.reports
	if line, _ := visit(first, s); line != nil || len(first.saved) != 1 {
		t.Fatalf("a first visit has no line but is recorded: %v %v", line, first.saved)
	}
	off, s := rig(5 * 24 * time.Hour)
	off.enabled = false
	off.reports = f.reports
	if line, _ := visit(off, s); line != nil || len(off.saved) != 0 {
		t.Fatal("assistant off: no line and nothing recorded")
	}
}

func TestNoFactsNoLine(t *testing.T) {
	f, s := rig(5 * 24 * time.Hour)
	if line, err := visit(f, s); line != nil || err != nil {
		t.Fatalf("no facts, no line: %v %v", line, err)
	}
}

func TestWhereItStoppedAndANextStepFromAWaitingCard(t *testing.T) {
	f, s := rig(4*24*time.Hour + time.Hour)
	f.reports = []domain.ReportRecord{
		report(domain.ReportCheckpoint, "Old note that is not the latest.", 90*time.Hour),
		report(domain.ReportCheckpoint, "Import step finished. More text after the first sentence.", 80*time.Hour),
	}
	f.items = []domain.StandItem{card("a", "Which format?"), card("b", "Second"), card("c", "Answered", func(i *domain.StandItem) { i.AnsweredAt = now }),
		card("d", "Info", func(i *domain.StandItem) { i.Category = domain.StandCategoryInfo }),
		card("e", "Other project", func(i *domain.StandItem) { i.ProjectID = "p2" })}
	line, _ := visit(f, s)
	if line == nil || line.Days != 4 {
		t.Fatalf("line = %+v", line)
	}
	for _, want := range []string{"Je was 4 dagen weg.", "Laatste stand: Import step finished.", "Volgende stap: beantwoord “Which format?” (en nog 1)."} {
		if !strings.Contains(line.Text, want) {
			t.Fatalf("missing %q in %q", want, line.Text)
		}
	}
	if strings.Contains(line.Text, "More text") || strings.Contains(line.Text, "Old note") {
		t.Fatalf("one sentence, latest report only: %q", line.Text)
	}
}

func TestNextStepOrderWaitingCardBeforePullRequestBeforeReport(t *testing.T) {
	f, _ := rig(5 * 24 * time.Hour)
	f.reports = []domain.ReportRecord{report(domain.ReportStuck, "Blocked on a flaky test.", 100*time.Hour)}
	sess := fakeSessions{{SessionRecord: domain.SessionRecord{DisplayName: "Add export"}, Status: domain.StatusCIFailed}}
	line, _ := visit(f, sess)
	if !strings.Contains(line.Text, "de tests van “Add export” falen.") {
		t.Fatalf("a failing PR comes before the report: %q", line.Text)
	}
	f.items = []domain.StandItem{card("a", "Pick one")}
	line, _ = visit(f, sess)
	if !strings.Contains(line.Text, "beantwoord “Pick one”") || strings.Contains(line.Text, "tests") {
		t.Fatalf("a waiting card comes first: %q", line.Text)
	}
	f.items = nil
	ready := fakeSessions{{SessionRecord: domain.SessionRecord{DisplayName: "Add export"}, Status: domain.StatusMergeable}}
	line, _ = visit(f, ready)
	if !strings.Contains(line.Text, "jij beslist over samenvoegen") {
		t.Fatalf("a mergeable PR is the owner's call: %q", line.Text)
	}
	line, _ = visit(f, nil)
	if !strings.Contains(line.Text, "kijk wat de werker nodig heeft.") {
		t.Fatalf("a stuck worker with nothing else: %q", line.Text)
	}
}

func TestACardSetAsideForALaterDayIsNotTheNextStep(t *testing.T) {
	f, s := rig(5 * 24 * time.Hour)
	f.reports = []domain.ReportRecord{report(domain.ReportCheckpoint, "Did a thing.", 100*time.Hour)}
	f.items = []domain.StandItem{card("a", "Later", func(i *domain.StandItem) { i.Category = domain.StandCategoryLater; i.Due = "2027-02-01" })}
	line, _ := visit(f, s)
	if strings.Contains(line.Text, "beantwoord") {
		t.Fatalf("set aside until next month: %q", line.Text)
	}
}
