package store_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// A prune empties the raw archive of long-ended sessions and nothing else: the
// chat stays, a replayed event is still recognised, and turn.completed rows stay
// whole for the authentication check.
func TestPruneProviderEventsKeepsTheChatAndWhatReadersNeed(t *testing.T) {
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	ctx := context.Background()
	seedProject(t, s, "del")
	old := terminalSession(t, s, "del", 0)
	recent := terminalSession(t, s, "del", 0)
	live, err := s.CreateSession(ctx, sampleRecord("del"))
	mustNoError(t, err)
	now := time.Now().UTC()
	raw := openRawDB(t, dir)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := raw.ExecContext(ctx, query, args...); err != nil {
			t.Fatalf("%s: %v", query, err)
		}
	}
	// 1200 rows with an id and 40 without take more than one batch.
	seed := func(id domain.SessionID, conversation string) {
		t.Helper()
		if _, err := s.CreateConversation(ctx, conversation, domain.ConversationScopeSession, "del", id, now); err != nil {
			t.Fatalf("create conversation: %v", err)
		}
		insert := `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
INSERT INTO conversation_provider_events (conversation_id, session_id, provider_event_id, method, payload_json, received_at)
SELECT ?1, ?2, %s, '%s', '{"text":"0123456789"}', ?4 FROM n`
		exec(fmt.Sprintf(insert, "'item-' || i", "message.completed"), conversation, id, 1200, now)
		exec(fmt.Sprintf(insert, "''", "message.delta"), conversation, id, 40, now)
		exec(fmt.Sprintf(insert, "'turn-' || i", "turn.completed"), conversation, id, 3, now)
		exec(`INSERT INTO conversation_activities (id, conversation_id, sequence, kind, status, created_at, updated_at)
VALUES (?1 || '-activity', ?1, 1, 'command', 'completed', ?2, ?2)`, conversation, now)
	}
	seed(old.ID, "conv-old")
	seed(recent.ID, "conv-recent")
	seed(live.ID, "conv-live")
	week := now.Add(-7 * 24 * time.Hour)
	exec(`UPDATE sessions SET terminated_at = ? WHERE id = ?`, now.Add(-8*24*time.Hour), old.ID)
	exec(`UPDATE sessions SET terminated_at = ? WHERE id = ?`, now.Add(-6*24*time.Hour), recent.ID)

	prunable, err := s.PrunableProviderEvents(ctx, week)
	mustNoError(t, err)
	if len(prunable) != 1 || prunable[0].SessionID != old.ID || prunable[0].Rows != 1240 || prunable[0].Bytes != 1240*21 {
		t.Fatalf("prunable = %+v", prunable)
	}
	count := func(want int, query string, args ...any) {
		t.Helper()
		if got := countRows(t, raw, query, args...); got != want {
			t.Fatalf("%s %v = %d, want %d", query, args, got, want)
		}
	}
	rows, bytes, err := s.PruneProviderEvents(ctx, prunable[0])
	mustNoError(t, err)
	if rows != 1240 || bytes != 1240*21 {
		t.Fatalf("pruned %d rows, %d bytes", rows, bytes)
	}
	const of = `SELECT count(*) FROM conversation_provider_events WHERE session_id = ?`
	count(1203, of, old.ID)
	count(1200, of+` AND payload_json = '{}' AND provider_event_id <> ''`, old.ID)
	count(0, of+` AND provider_event_id = ''`, old.ID)
	count(3, of+` AND method = 'turn.completed' AND payload_json <> '{}'`, old.ID)
	count(1243, of, recent.ID)
	count(1243, of+` AND payload_json <> '{}'`, live.ID)
	count(1, `SELECT count(*) FROM conversation_activities WHERE conversation_id = 'conv-old'`)

	// A replayed history event is still recognised, so it is not projected twice.
	result, err := raw.ExecContext(ctx, `INSERT OR IGNORE INTO conversation_provider_events
(conversation_id, session_id, provider_event_id, method, payload_json, received_at)
VALUES ('conv-old', ?, 'item-7', 'message.completed', '{}', ?)`, old.ID, now)
	mustNoError(t, err)
	if n, _ := result.RowsAffected(); n != 0 {
		t.Fatalf("a replayed event was inserted again (%d)", n)
	}

	// Nothing is left to do.
	again, err := s.PrunableProviderEvents(ctx, week)
	mustNoError(t, err)
	if len(again) != 0 {
		t.Fatalf("prunable again = %+v", again)
	}
}

func TestPruneProviderEventsStopsForARestoredOrSharedSession(t *testing.T) {
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	ctx := context.Background()
	seedProject(t, s, "del")
	old := terminalSession(t, s, "del", 0)
	live, err := s.CreateSession(ctx, sampleRecord("del"))
	mustNoError(t, err)
	now := time.Now().UTC()
	raw := openRawDB(t, dir)
	if _, err := s.CreateConversation(ctx, "conv", domain.ConversationScopeSession, "del", old.ID, now); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.ExecContext(ctx, `INSERT INTO conversation_provider_events
(conversation_id, session_id, provider_event_id, method, payload_json, received_at)
VALUES ('conv', ?, 'one', 'message.completed', '{"a":1}', ?)`, old.ID, now); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.ExecContext(ctx, `UPDATE sessions SET terminated_at = ? WHERE id = ?`, now.Add(-30*24*time.Hour), old.ID); err != nil {
		t.Fatal(err)
	}
	week := now.Add(-7 * 24 * time.Hour)
	prunable, err := s.PrunableProviderEvents(ctx, week)
	mustNoError(t, err)
	if len(prunable) != 1 {
		t.Fatalf("prunable = %+v", prunable)
	}
	untouched := func() {
		t.Helper()
		rows, _, err := s.PruneProviderEvents(ctx, prunable[0])
		mustNoError(t, err)
		if n := countRows(t, raw, `SELECT count(*) FROM conversation_provider_events WHERE payload_json = '{"a":1}'`); rows != 0 || n != 1 {
			t.Fatalf("pruned %d, %d rows left", rows, n)
		}
	}

	// Another, live, session now owns the conversation.
	if _, err := raw.ExecContext(ctx, `UPDATE conversations SET current_session_id = ? WHERE id = 'conv'`, live.ID); err != nil {
		t.Fatal(err)
	}
	untouched()
	if _, err := raw.ExecContext(ctx, `UPDATE conversations SET current_session_id = ? WHERE id = 'conv'`, old.ID); err != nil {
		t.Fatal(err)
	}
	// Restored between the plan and the apply.
	if _, err := raw.ExecContext(ctx, `UPDATE sessions SET is_terminated = 0 WHERE id = ?`, old.ID); err != nil {
		t.Fatal(err)
	}
	untouched()
}

func TestDatabaseSpaceIsReturnedInSteps(t *testing.T) {
	s := sqlitetest.MustOpenAt(t, t.TempDir())
	ctx := context.Background()
	space, err := s.DatabaseSpace(ctx)
	mustNoError(t, err)
	if space.PageSize <= 0 || !space.Incremental {
		t.Fatalf("space = %+v", space)
	}
	mustNoError(t, s.IncrementalVacuum(ctx, 16))
	mustNoError(t, s.CheckpointPassive(ctx))
}
