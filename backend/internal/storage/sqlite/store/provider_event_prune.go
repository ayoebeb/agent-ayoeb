package store

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Pruning the raw provider event archive of ended sessions.
//
// The visible chat, transcripts and usage are read from the projected tables, not
// from this one. Two readers of conversation_provider_events remain, and a prune
// keeps what each needs:
//
//   - the unique (conversation_id, provider_event_id) index is how a replayed
//     event (a native history import after a restore or an interface switch) is
//     recognised and not projected twice, so a row with a provider event id stays
//     and only its payload is emptied;
//   - SelectVerifiedAuthenticationTurn reads the payload of turn.completed rows,
//     so those are left whole.
//
// A row without a provider event id is read by neither and is deleted.
// ProviderEventsSince, the manual recovery read, has no caller in the daemon; for
// a pruned session it no longer returns what the provider said.

// prunedEventPayload replaces the payload of a row kept for its identity.
const prunedEventPayload = "{}"

// pruneEventBatch bounds one write transaction, so the writer lock is held for
// milliseconds and live sessions keep writing in between.
const pruneEventBatch = 500

// prunableEventRows are the rows of session ?1 a prune acts on. A conversation
// another, still live, session now owns is left alone.
const prunableEventRows = `FROM conversation_provider_events e
WHERE e.session_id = ?1 AND e.method <> 'turn.completed' AND e.payload_json <> '` + prunedEventPayload + `'
  AND NOT EXISTS (
    SELECT 1 FROM conversations c
    JOIN sessions owner ON owner.id = c.current_session_id
    WHERE c.id = e.conversation_id AND owner.is_terminated = 0
  )`

// PrunableProviderEvents lists, per session that ended before endedBefore, what a
// prune would remove. A session with no recorded end time is left out.
func (s *Store) PrunableProviderEvents(ctx context.Context, endedBefore time.Time) ([]domain.EndedSessionEvents, error) {
	rows, err := s.readDB.QueryContext(ctx, `SELECT id, terminated_at, CAST(terminated_at AS TEXT)
FROM sessions WHERE is_terminated = 1 AND terminated_at IS NOT NULL ORDER BY id`)
	if err != nil {
		return nil, fmt.Errorf("list ended sessions: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var ended []domain.EndedSessionEvents
	for rows.Next() {
		var (
			id    string
			at    sql.NullTime
			stamp string
		)
		if err := rows.Scan(&id, &at, &stamp); err != nil {
			return nil, fmt.Errorf("read ended session: %w", err)
		}
		if at.Valid && at.Time.Before(endedBefore) {
			ended = append(ended, domain.EndedSessionEvents{SessionID: domain.SessionID(id), EndedAt: at.Time, EndedStamp: stamp})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list ended sessions: %w", err)
	}
	prunable := make([]domain.EndedSessionEvents, 0, len(ended))
	for _, session := range ended {
		query := `SELECT count(*), COALESCE(sum(length(CAST(e.payload_json AS BLOB))), 0) ` + prunableEventRows
		if err := s.readDB.QueryRowContext(ctx, query, session.SessionID).Scan(&session.Rows, &session.Bytes); err != nil {
			return nil, fmt.Errorf("size provider events of %s: %w", session.SessionID, err)
		}
		if session.Rows > 0 {
			prunable = append(prunable, session)
		}
	}
	return prunable, nil
}

// PruneProviderEvents prunes one ended session's archive in small batches. Every
// batch checks again, inside its own transaction, that the session is still the
// ended one that was listed: a restore stops the prune. It returns how many rows
// were pruned and their payload bytes, also when it stops on an error.
func (s *Store) PruneProviderEvents(ctx context.Context, session domain.EndedSessionEvents) (rows, bytes int64, err error) {
	var after int64
	for {
		if err := ctx.Err(); err != nil {
			return rows, bytes, err
		}
		n, size, last, err := s.pruneProviderEventBatch(ctx, session, after)
		if err != nil {
			return rows, bytes, fmt.Errorf("prune provider events of %s: %w", session.SessionID, err)
		}
		if n == 0 {
			return rows, bytes, nil
		}
		rows, bytes, after = rows+n, bytes+size, last
	}
}

func (s *Store) pruneProviderEventBatch(ctx context.Context, session domain.EndedSessionEvents, after int64) (n, size, last int64, err error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var still int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM sessions
WHERE id = ?1 AND is_terminated = 1 AND CAST(terminated_at AS TEXT) = ?2`,
		session.SessionID, session.EndedStamp).Scan(&still); err != nil {
		return 0, 0, 0, err
	}
	if still == 0 {
		return 0, 0, 0, nil
	}
	found, err := tx.QueryContext(ctx, `SELECT e.id, e.provider_event_id = '', length(CAST(e.payload_json AS BLOB)) `+
		prunableEventRows+` AND e.id > ?2 ORDER BY e.id LIMIT ?3`, session.SessionID, after, pruneEventBatch)
	if err != nil {
		return 0, 0, 0, err
	}
	var remove, empty []any
	for found.Next() {
		var (
			id, length int64
			anonymous  bool
		)
		if err := found.Scan(&id, &anonymous, &length); err != nil {
			_ = found.Close()
			return 0, 0, 0, err
		}
		if anonymous {
			remove = append(remove, id)
		} else {
			empty = append(empty, id)
		}
		n, size, last = n+1, size+length, id
	}
	if err := found.Close(); err != nil {
		return 0, 0, 0, err
	}
	if err := found.Err(); err != nil {
		return 0, 0, 0, err
	}
	in := func(ids []any) string { return "(" + strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",") + ")" }
	if len(remove) > 0 {
		if _, err := tx.ExecContext(ctx, `DELETE FROM conversation_provider_events WHERE id IN `+in(remove), remove...); err != nil {
			return 0, 0, 0, err
		}
	}
	if len(empty) > 0 {
		query := `UPDATE conversation_provider_events SET payload_json = '` + prunedEventPayload + `' WHERE id IN ` + in(empty)
		if _, err := tx.ExecContext(ctx, query, empty...); err != nil {
			return 0, 0, 0, err
		}
	}
	return n, size, last, tx.Commit()
}

// DatabaseSpace reports the free pages inside the database file.
func (s *Store) DatabaseSpace(ctx context.Context) (domain.DatabaseSpace, error) {
	var space domain.DatabaseSpace
	var autoVacuum int64
	for pragma, into := range map[string]*int64{"page_size": &space.PageSize, "freelist_count": &space.FreePages, "auto_vacuum": &autoVacuum} {
		if err := s.writeDB.QueryRowContext(ctx, "PRAGMA "+pragma).Scan(into); err != nil {
			return space, fmt.Errorf("%s: %w", pragma, err)
		}
	}
	space.Incremental = autoVacuum == 2
	return space, nil
}

// CheckpointPassive moves committed pages from the write-ahead log into the
// database file without waiting for readers or writers, which is when a shrunk
// database becomes a shorter file.
func (s *Store) CheckpointPassive(ctx context.Context) error {
	if _, err := s.writeDB.ExecContext(ctx, "PRAGMA wal_checkpoint(PASSIVE)"); err != nil {
		return fmt.Errorf("wal checkpoint: %w", err)
	}
	return nil
}
