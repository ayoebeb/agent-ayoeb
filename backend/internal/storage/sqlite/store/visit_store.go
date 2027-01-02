package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// GetProjectVisit returns when the owner last opened the project, and false when
// there is no visit on record.
func (s *Store) GetProjectVisit(ctx context.Context, project domain.ProjectID) (time.Time, bool, error) {
	var ms int64
	err := s.readDB.QueryRowContext(ctx, `SELECT visited_ms FROM project_visits WHERE project_id = ?`, string(project)).Scan(&ms)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, false, nil
	}
	if err != nil {
		return time.Time{}, false, fmt.Errorf("read project visit: %w", err)
	}
	return time.UnixMilli(ms), true, nil
}

// SaveProjectVisit records that the owner opened the project at the given time.
func (s *Store) SaveProjectVisit(ctx context.Context, project domain.ProjectID, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.writeDB.ExecContext(ctx,
		`INSERT INTO project_visits (project_id, visited_ms) VALUES (?, ?)
		 ON CONFLICT (project_id) DO UPDATE SET visited_ms = excluded.visited_ms`, string(project), at.UnixMilli())
	if err != nil {
		return fmt.Errorf("save project visit: %w", err)
	}
	return nil
}
