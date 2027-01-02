package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// GetAssistantMorning returns the morning card's state; a fresh install gets the
// defaults (08:00, every day).
func (s *Store) GetAssistantMorning(ctx context.Context) (domain.AssistantMorning, error) {
	out := domain.AssistantMorning{Time: domain.DefaultMorningTime}
	var cleanup string
	err := s.readDB.QueryRowContext(ctx,
		`SELECT at_time, level, last_day, weekly_day, notices_day, notices_count, cleanup FROM assistant_morning WHERE id = 1`).
		Scan(&out.Time, &out.Level, &out.LastDay, &out.WeeklyDay, &out.NoticesDay, &out.NoticesCount, &cleanup)
	if errors.Is(err, sql.ErrNoRows) {
		return out, nil
	}
	if err != nil {
		return domain.AssistantMorning{}, fmt.Errorf("read assistant morning: %w", err)
	}
	if err := json.Unmarshal([]byte(cleanup), &out.Cleanup); err != nil {
		out.Cleanup = nil // a proposal that cannot be read is no proposal
	}
	return out, nil
}

// SaveAssistantMorning replaces the morning card's state.
func (s *Store) SaveAssistantMorning(ctx context.Context, in domain.AssistantMorning) error {
	cleanup, err := json.Marshal(in.Cleanup)
	if err != nil || in.Cleanup == nil {
		cleanup = []byte("[]")
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err = s.writeDB.ExecContext(ctx,
		`INSERT INTO assistant_morning (id, at_time, level, last_day, weekly_day, notices_day, notices_count, cleanup)
		 VALUES (1, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT (id) DO UPDATE SET at_time = excluded.at_time, level = excluded.level, last_day = excluded.last_day,
		   weekly_day = excluded.weekly_day, notices_day = excluded.notices_day, notices_count = excluded.notices_count,
		   cleanup = excluded.cleanup`,
		in.Time, in.Level, in.LastDay, in.WeeklyDay, in.NoticesDay, in.NoticesCount, string(cleanup))
	if err != nil {
		return fmt.Errorf("save assistant morning: %w", err)
	}
	return nil
}
