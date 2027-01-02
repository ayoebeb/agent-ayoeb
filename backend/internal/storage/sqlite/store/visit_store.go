package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// GetProjectVisit returns when the owner last opened the project, for how many days
// away the "where was I" line still waits to be closed (0: none), and false when
// there is no visit on record.
func (s *Store) GetProjectVisit(ctx context.Context, project domain.ProjectID) (time.Time, int, bool, error) {
	var ms int64
	var pending int
	err := s.readDB.QueryRowContext(ctx, `SELECT visited_ms, pending_days FROM project_visits WHERE project_id = ?`, string(project)).Scan(&ms, &pending)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, 0, false, nil
	}
	if err != nil {
		return time.Time{}, 0, false, fmt.Errorf("read project visit: %w", err)
	}
	return time.UnixMilli(ms), pending, true, nil
}

// SaveProjectVisit records the time the owner opened the project and the days away of
// the line that waits (0: none).
func (s *Store) SaveProjectVisit(ctx context.Context, project domain.ProjectID, at time.Time, pendingDays int) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.writeDB.ExecContext(ctx,
		`INSERT INTO project_visits (project_id, visited_ms, pending_days) VALUES (?, ?, ?)
		 ON CONFLICT (project_id) DO UPDATE SET visited_ms = excluded.visited_ms, pending_days = excluded.pending_days`,
		string(project), at.UnixMilli(), pendingDays)
	if err != nil {
		return fmt.Errorf("save project visit: %w", err)
	}
	return nil
}
