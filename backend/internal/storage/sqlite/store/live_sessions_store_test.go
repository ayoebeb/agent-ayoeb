package store_test

import (
	"context"
	"database/sql"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// seedLiveAndTerminated creates two projects with a mix of live and terminated
// sessions and returns the ids of the live ones in listing order.
func seedLiveAndTerminated(t *testing.T, s interface {
	CreateSession(context.Context, domain.SessionRecord) (domain.SessionRecord, error)
}, terminated int) []domain.SessionID {
	t.Helper()
	ctx := context.Background()
	var live []domain.SessionID
	for _, project := range []string{"aaa", "bbb"} {
		for i := 0; i < terminated; i++ {
			rec := sampleRecord(project)
			rec.IsTerminated = true
			rec.Metadata.WorkspacePath = ""
			if _, err := s.CreateSession(ctx, rec); err != nil {
				t.Fatal(err)
			}
		}
		worker := sampleRecord(project)
		worker.Metadata.PreviewURL = "/preview/" + project + "/index.html"
		created, err := s.CreateSession(ctx, worker)
		if err != nil {
			t.Fatal(err)
		}
		live = append(live, created.ID)
		orchestrator := sampleRecord(project)
		orchestrator.Kind = domain.KindOrchestrator
		created, err = s.CreateSession(ctx, orchestrator)
		if err != nil {
			t.Fatal(err)
		}
		live = append(live, created.ID)
	}
	return live
}

func TestListLiveSessionsMatchesAllSessionsWithoutTerminated(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "aaa")
	seedProject(t, s, "bbb")
	liveIDs := seedLiveAndTerminated(t, s, 6)

	all, err := s.ListAllSessions(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var want []domain.SessionRecord
	for _, rec := range all {
		if !rec.IsTerminated {
			want = append(want, rec)
		}
	}
	got, err := s.ListLiveSessions(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(all) != 16 || len(got) != 4 {
		t.Fatalf("all=%d live=%d, want 16 and 4", len(all), len(got))
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ListLiveSessions differs from ListAllSessions without terminated rows:\n got %+v\nwant %+v", got, want)
	}
	var gotIDs []domain.SessionID
	for _, rec := range got {
		gotIDs = append(gotIDs, rec.ID)
	}
	if !reflect.DeepEqual(gotIDs, liveIDs) {
		t.Fatalf("live ids = %v, want %v", gotIDs, liveIDs)
	}
}

func TestListLivePreviewSessionsReturnsLiveWorkersOnly(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "aaa")
	seedProject(t, s, "bbb")
	seedLiveAndTerminated(t, s, 3)

	got, err := s.ListLivePreviewSessions(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 {
		t.Fatalf("want the 2 live workers, got %+v", got)
	}
	for _, facts := range got {
		rec, ok, err := s.GetSession(ctx, facts.ID)
		if err != nil || !ok {
			t.Fatalf("get %s: ok=%v err=%v", facts.ID, ok, err)
		}
		want := domain.PreviewSessionFacts{
			ID:              rec.ID,
			WorkspacePath:   rec.Metadata.WorkspacePath,
			PreviewURL:      rec.Metadata.PreviewURL,
			PreviewRevision: rec.Metadata.PreviewRevision,
		}
		if rec.Kind != domain.KindWorker || rec.IsTerminated || facts != want || facts.PreviewURL == "" {
			t.Fatalf("facts %+v do not match live worker %+v", facts, rec)
		}
	}
}

// The loops run every few seconds (the preview poller four times a second), so
// what matters is that they stay off the terminated history: the plan must use
// the partial indexes of the live rows instead of scanning the sessions table,
// however many terminated sessions it holds. Keep the SQL below in step with
// ListLiveSessions and ListLivePreviewSessions in queries/sessions.sql.
func TestLiveSessionQueriesUseLiveOnlyIndexes(t *testing.T) {
	dataDir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dataDir)
	seedProject(t, s, "aaa")
	seedProject(t, s, "bbb")
	seedLiveAndTerminated(t, s, 50)
	raw, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "ao.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })

	cases := []struct {
		name, query, wantIndex string
	}{
		{"live sessions", `SELECT * FROM sessions WHERE is_terminated = 0 ORDER BY project_id, num`, "idx_sessions_live"},
		{"preview facts", `SELECT id, workspace_path, preview_url, preview_revision FROM sessions WHERE is_terminated = 0 AND kind = 'worker' ORDER BY id`, "COVERING INDEX idx_sessions_live_worker_preview"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rows, err := raw.Query("EXPLAIN QUERY PLAN " + tc.query)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = rows.Close() }()
			var plan []string
			for rows.Next() {
				var id, parent, unused int
				var detail string
				if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
					t.Fatal(err)
				}
				plan = append(plan, detail)
			}
			if err := rows.Err(); err != nil {
				t.Fatal(err)
			}
			joined := strings.Join(plan, "\n")
			if !strings.Contains(joined, tc.wantIndex) || strings.Contains(joined, "SCAN sessions\n") || strings.HasSuffix(joined, "SCAN sessions") || strings.Contains(joined, "USE TEMP B-TREE") {
				t.Fatalf("plan does not use %q alone:\n%s", tc.wantIndex, joined)
			}
		})
	}
}
