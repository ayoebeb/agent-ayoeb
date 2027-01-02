package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// GetAssistantSettings returns the assistant's settings; a fresh install has
// none stored and gets the defaults, with the assistant off.
func (s *Store) GetAssistantSettings(ctx context.Context) (domain.AssistantSettings, error) {
	var out domain.AssistantSettings
	var enabled int
	var session string
	err := s.readDB.QueryRowContext(ctx,
		`SELECT enabled, memory_folder, model, effort, daily_run_cap, session_id, updated_at
		 FROM assistant_settings WHERE id = 1`).
		Scan(&enabled, &out.MemoryFolder, &out.Model, &out.Effort, &out.DailyRunCap, &session, &out.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.AssistantSettings{Model: domain.DefaultAssistantModel, DailyRunCap: domain.DefaultAssistantDailyRunCap}, nil
	}
	if err != nil {
		return domain.AssistantSettings{}, fmt.Errorf("read assistant settings: %w", err)
	}
	out.Enabled = enabled != 0
	out.SessionID = domain.SessionID(session)
	return out, nil
}

// SaveAssistantSettings replaces the assistant's settings.
func (s *Store) SaveAssistantSettings(ctx context.Context, in domain.AssistantSettings) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	enabled := 0
	if in.Enabled {
		enabled = 1
	}
	_, err := s.writeDB.ExecContext(ctx,
		`INSERT INTO assistant_settings (id, enabled, memory_folder, model, effort, daily_run_cap, session_id, updated_at)
		 VALUES (1, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, memory_folder = excluded.memory_folder,
		   model = excluded.model, effort = excluded.effort, daily_run_cap = excluded.daily_run_cap,
		   session_id = excluded.session_id, updated_at = excluded.updated_at`,
		enabled, in.MemoryFolder, in.Model, in.Effort, in.DailyRunCap, string(in.SessionID), in.UpdatedAt.UTC())
	if err != nil {
		return fmt.Errorf("save assistant settings: %w", err)
	}
	return nil
}

// ListAssistantNotes returns what the assistant remembers, oldest first.
func (s *Store) ListAssistantNotes(ctx context.Context) ([]domain.AssistantNote, error) {
	rows, err := s.readDB.QueryContext(ctx,
		`SELECT id, text, source, created_at FROM assistant_notes ORDER BY created_at, id`)
	if err != nil {
		return nil, fmt.Errorf("list assistant notes: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := []domain.AssistantNote{}
	for rows.Next() {
		var n domain.AssistantNote
		if err := rows.Scan(&n.ID, &n.Text, &n.Source, &n.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan assistant note: %w", err)
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// AddAssistantNote stores one remembered line.
func (s *Store) AddAssistantNote(ctx context.Context, n domain.AssistantNote) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.writeDB.ExecContext(ctx,
		`INSERT INTO assistant_notes (id, text, source, created_at) VALUES (?, ?, ?, ?)`,
		n.ID, n.Text, n.Source, n.CreatedAt.UTC())
	if err != nil {
		return fmt.Errorf("add assistant note: %w", err)
	}
	return nil
}

// UpdateAssistantNote corrects the text of a remembered line and reports whether it existed.
func (s *Store) UpdateAssistantNote(ctx context.Context, id, text string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	res, err := s.writeDB.ExecContext(ctx, `UPDATE assistant_notes SET text = ? WHERE id = ?`, text, id)
	if err != nil {
		return false, fmt.Errorf("update assistant note: %w", err)
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// DeleteAssistantNote forgets one line and reports whether it existed.
func (s *Store) DeleteAssistantNote(ctx context.Context, id string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	res, err := s.writeDB.ExecContext(ctx, `DELETE FROM assistant_notes WHERE id = ?`, id)
	if err != nil {
		return false, fmt.Errorf("delete assistant note: %w", err)
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// ClearAssistantNotes forgets everything the assistant remembers.
func (s *Store) ClearAssistantNotes(ctx context.Context) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.writeDB.ExecContext(ctx, `DELETE FROM assistant_notes`); err != nil {
		return fmt.Errorf("clear assistant notes: %w", err)
	}
	return nil
}

// UpsertAssistantHandoff stores the task behind a card version, replacing an
// earlier one for the same card.
func (s *Store) UpsertAssistantHandoff(ctx context.Context, h domain.AssistantHandoff) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.writeDB.ExecContext(ctx,
		`INSERT INTO assistant_handoffs (card_id, card_revision, project_id, task, yes_label, created_at, sent_at)
		 VALUES (?, ?, ?, ?, ?, ?, NULL)
		 ON CONFLICT (card_id) DO UPDATE SET card_revision = excluded.card_revision,
		   project_id = excluded.project_id, task = excluded.task, yes_label = excluded.yes_label,
		   created_at = excluded.created_at, sent_at = NULL`,
		h.CardID, h.CardRevision, string(h.ProjectID), h.Task, h.YesLabel, h.CreatedAt.UTC())
	if err != nil {
		return fmt.Errorf("store assistant handoff: %w", err)
	}
	return nil
}

// GetAssistantHandoff returns the handoff of a card.
func (s *Store) GetAssistantHandoff(ctx context.Context, cardID string) (domain.AssistantHandoff, bool, error) {
	var h domain.AssistantHandoff
	var project string
	var sent sql.NullTime
	err := s.readDB.QueryRowContext(ctx,
		`SELECT card_id, card_revision, project_id, task, yes_label, created_at, sent_at
		 FROM assistant_handoffs WHERE card_id = ?`, cardID).
		Scan(&h.CardID, &h.CardRevision, &project, &h.Task, &h.YesLabel, &h.CreatedAt, &sent)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.AssistantHandoff{}, false, nil
	}
	if err != nil {
		return domain.AssistantHandoff{}, false, fmt.Errorf("read assistant handoff: %w", err)
	}
	h.ProjectID = domain.ProjectID(project)
	if sent.Valid {
		h.SentAt = sent.Time
	}
	return h, true, nil
}

// ClaimAssistantHandoff marks the handoff of one card version as sent, and
// reports whether this call was the one that did. A second call, or a call for
// another version, gets false: a task is sent once.
func (s *Store) ClaimAssistantHandoff(ctx context.Context, cardID, revision string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	res, err := s.writeDB.ExecContext(ctx,
		`UPDATE assistant_handoffs SET sent_at = ?
		 WHERE card_id = ? AND card_revision = ? AND sent_at IS NULL`, at.UTC(), cardID, revision)
	if err != nil {
		return false, fmt.Errorf("claim assistant handoff: %w", err)
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// ReleaseAssistantHandoff reopens a claimed handoff whose message was not delivered.
func (s *Store) ReleaseAssistantHandoff(ctx context.Context, cardID, revision string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.writeDB.ExecContext(ctx,
		`UPDATE assistant_handoffs SET sent_at = NULL WHERE card_id = ? AND card_revision = ?`, cardID, revision)
	if err != nil {
		return fmt.Errorf("release assistant handoff: %w", err)
	}
	return nil
}

// DeleteAssistantHandoff drops the handoff of a card that was removed.
func (s *Store) DeleteAssistantHandoff(ctx context.Context, cardID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.writeDB.ExecContext(ctx, `DELETE FROM assistant_handoffs WHERE card_id = ?`, cardID); err != nil {
		return fmt.Errorf("delete assistant handoff: %w", err)
	}
	return nil
}

// AddAssistantRun counts one run of the assistant's model on a local day.
func (s *Store) AddAssistantRun(ctx context.Context, day, reason string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.writeDB.ExecContext(ctx,
		`INSERT INTO assistant_runs (day, reason, runs) VALUES (?, ?, 1)
		 ON CONFLICT (day, reason) DO UPDATE SET runs = runs + 1`, day, reason)
	if err != nil {
		return fmt.Errorf("count assistant run: %w", err)
	}
	return nil
}

// AssistantRuns returns the runs of one local day by reason.
func (s *Store) AssistantRuns(ctx context.Context, day string) (map[string]int, error) {
	rows, err := s.readDB.QueryContext(ctx, `SELECT reason, runs FROM assistant_runs WHERE day = ?`, day)
	if err != nil {
		return nil, fmt.Errorf("read assistant runs: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[string]int{}
	for rows.Next() {
		var reason string
		var n int
		if err := rows.Scan(&reason, &n); err != nil {
			return nil, fmt.Errorf("scan assistant runs: %w", err)
		}
		out[reason] = n
	}
	return out, rows.Err()
}

// ClaimAssistantCapture records a capture by its client id and reports whether it
// was already delivered. A capture that was received but not delivered (the
// assistant could not be reached) is handed out again, so a retry finishes it.
func (s *Store) ClaimAssistantCapture(ctx context.Context, id, source string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	stamp := at.UTC().Format(time.RFC3339Nano)
	if _, err := s.writeDB.ExecContext(ctx,
		`INSERT INTO assistant_captures (id, source, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING`,
		id, source, stamp); err != nil {
		return false, fmt.Errorf("record assistant capture: %w", err)
	}
	// Old ids are no use any more: a client repeats a send within minutes.
	if _, err := s.writeDB.ExecContext(ctx, `DELETE FROM assistant_captures WHERE created_at < ?`,
		at.UTC().AddDate(0, 0, -30).Format(time.RFC3339Nano)); err != nil {
		return false, fmt.Errorf("prune assistant captures: %w", err)
	}
	var delivered sql.NullString
	if err := s.writeDB.QueryRowContext(ctx, `SELECT delivered_at FROM assistant_captures WHERE id = ?`, id).Scan(&delivered); err != nil {
		return false, fmt.Errorf("read assistant capture: %w", err)
	}
	return delivered.Valid, nil
}

// MarkAssistantCaptureDelivered notes that the assistant has the capture.
func (s *Store) MarkAssistantCaptureDelivered(ctx context.Context, id string, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.writeDB.ExecContext(ctx, `UPDATE assistant_captures SET delivered_at = ? WHERE id = ?`,
		at.UTC().Format(time.RFC3339Nano), id); err != nil {
		return fmt.Errorf("mark assistant capture delivered: %w", err)
	}
	return nil
}
