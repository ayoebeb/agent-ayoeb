package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestMorningStateStartsAtEightEveryDayAndKeepsWhatWasSaved(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	got, err := s.GetAssistantMorning(ctx)
	if err != nil || got.Time != "08:00" || got.Level != domain.MorningEveryDay || got.Cleanup != nil {
		t.Fatalf("fresh = %+v, %v", got, err)
	}
	want := domain.AssistantMorning{
		Time: "07:30", Level: domain.MorningEveryOtherDay, LastDay: "2027-01-04", WeeklyDay: "2027-01-04",
		NoticesDay: "2027-01-04", NoticesCount: 2,
		Cleanup: []domain.MorningCleanupCard{{Project: "p1", ID: "c1", Revision: "r1", Title: "Oude vraag"}},
	}
	if err := s.SaveAssistantMorning(ctx, want); err != nil {
		t.Fatal(err)
	}
	got, err = s.GetAssistantMorning(ctx)
	if err != nil || got.Time != want.Time || got.Level != want.Level || got.LastDay != want.LastDay || got.WeeklyDay != want.WeeklyDay ||
		got.NoticesDay != want.NoticesDay || got.NoticesCount != want.NoticesCount || len(got.Cleanup) != 1 || got.Cleanup[0] != want.Cleanup[0] {
		t.Fatalf("saved = %+v, %v", got, err)
	}
	// An empty time is "off" and must not fall back to the default.
	want.Time = ""
	if err := s.SaveAssistantMorning(ctx, want); err != nil {
		t.Fatal(err)
	}
	if got, _ = s.GetAssistantMorning(ctx); got.Time != "" {
		t.Fatalf("empty time means off, got %q", got.Time)
	}
}

func TestProjectVisitsKeepTheLastOpeningAndTheLineThatWaits(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if _, _, found, err := s.GetProjectVisit(ctx, "p1"); err != nil || found {
		t.Fatalf("nothing on record yet: %v %v", found, err)
	}
	first := time.UnixMilli(1_800_000_000_000)
	if err := s.SaveProjectVisit(ctx, "p1", first, 0); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveProjectVisit(ctx, "p1", first.Add(time.Hour), 12); err != nil {
		t.Fatal(err)
	}
	got, pending, found, err := s.GetProjectVisit(ctx, "p1")
	if err != nil || !found || pending != 12 || !got.Equal(first.Add(time.Hour)) {
		t.Fatalf("visit = %v %v %v %v", got, pending, found, err)
	}
	if _, _, found, _ := s.GetProjectVisit(ctx, "p2"); found {
		t.Fatal("another project has its own visit")
	}
}
