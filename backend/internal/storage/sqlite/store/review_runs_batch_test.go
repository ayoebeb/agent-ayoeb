package store_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

func TestListCurrentHeadReviewRunsForSessionsBreaksTiesByIDAndSkipsOlderHeads(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	rec, _ := s.CreateSession(ctx, sampleRecord("mer"))
	now := time.Now().UTC().Truncate(time.Second)
	if err := s.WriteSCMObservation(ctx, domain.PullRequest{
		URL: "pr/1", SessionID: rec.ID, Number: 1, HeadSHA: "head2", UpdatedAt: now, ObservedAt: now,
	}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertReview(ctx, domain.Review{ID: "rev", SessionID: rec.ID, ProjectID: "mer", Harness: "claude-code", PRURL: "pr/1", CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	insert := func(id, sha string, harness domain.ReviewerHarness, at time.Time, verdict domain.ReviewVerdict) {
		t.Helper()
		if err := s.InsertReviewRun(ctx, domain.ReviewRun{
			ID: id, ReviewID: "rev", SessionID: rec.ID, Harness: harness, PRURL: "pr/1",
			TargetSHA: sha, Status: domain.ReviewRunComplete, Verdict: verdict, CreatedAt: at,
		}); err != nil {
			t.Fatalf("insert %s: %v", id, err)
		}
	}
	insert("a-tie", "head2", "claude-code", now, domain.VerdictChangesRequested)
	insert("b-tie", "head2", "claude-code", now, domain.VerdictApproved) // same instant, larger id wins
	insert("c-older-head", "head1", "codex", now.Add(time.Hour), domain.VerdictApproved)
	insert("d-other", "head2", "codex", now, domain.VerdictApproved)
	insert("e-retry", "head2", "codex", now.Add(time.Second), domain.VerdictChangesRequested) // newer retry wins

	got, err := s.ListCurrentHeadReviewRunsForSessions(ctx, []domain.SessionID{rec.ID})
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]bool{}
	for _, run := range got[rec.ID] {
		ids[run.ID] = true
	}
	if len(got[rec.ID]) != 2 || !ids["b-tie"] || !ids["e-retry"] {
		t.Fatalf("runs = %+v, want only b-tie and e-retry", got[rec.ID])
	}
	// Rows come oldest pass first (created_at, then id).
	if got[rec.ID][0].ID != "b-tie" || got[rec.ID][1].ID != "e-retry" {
		t.Fatalf("order = %s, %s; want recorded order b-tie, e-retry", got[rec.ID][0].ID, got[rec.ID][1].ID)
	}
}

// BenchmarkListCurrentHeadReviewRunsForSessions is the session list's review
// read on a fleet the size of a long-lived install: 300 sessions, 1,200 passes.
func BenchmarkListCurrentHeadReviewRunsForSessions(b *testing.B) {
	s := sqlitetest.MustOpen(b)
	ctx := context.Background()
	if err := s.UpsertProject(ctx, domain.ProjectRecord{ID: "mer", Path: "/tmp/mer", RegisteredAt: time.Now().UTC().Truncate(time.Second)}); err != nil {
		b.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	var ids []domain.SessionID
	for i := 0; i < 300; i++ {
		rec, err := s.CreateSession(ctx, sampleRecord("mer"))
		if err != nil {
			b.Fatal(err)
		}
		ids = append(ids, rec.ID)
		prURL := fmt.Sprintf("pr/%d", i)
		reviewID := fmt.Sprintf("rev-%d", i)
		if err := s.WriteSCMObservation(ctx, domain.PullRequest{
			URL: prURL, SessionID: rec.ID, Number: i + 1, HeadSHA: "head1", UpdatedAt: now, ObservedAt: now,
		}, nil, nil, nil, nil, ports.ReviewWritePreserve); err != nil {
			b.Fatal(err)
		}
		if err := s.UpsertReview(ctx, domain.Review{ID: reviewID, SessionID: rec.ID, ProjectID: "mer", Harness: "claude-code", PRURL: prURL, CreatedAt: now, UpdatedAt: now}); err != nil {
			b.Fatal(err)
		}
		for j := 0; j < 4; j++ {
			if err := s.InsertReviewRun(ctx, domain.ReviewRun{
				ID: fmt.Sprintf("run-%d-%d", i, j), ReviewID: reviewID, SessionID: rec.ID,
				Harness: "claude-code", PRURL: prURL, TargetSHA: "head1", Status: domain.ReviewRunComplete,
				Verdict: domain.VerdictApproved, CreatedAt: now.Add(time.Duration(j) * time.Second),
			}); err != nil {
				b.Fatal(err)
			}
		}
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		got, err := s.ListCurrentHeadReviewRunsForSessions(ctx, ids)
		if err != nil {
			b.Fatal(err)
		}
		if len(got) != len(ids) {
			b.Fatalf("got %d sessions", len(got))
		}
	}
}
