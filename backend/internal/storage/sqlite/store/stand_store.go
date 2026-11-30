package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// GetStandItem returns one item of a project's Stand.
func (s *Store) GetStandItem(ctx context.Context, project domain.ProjectID, id string) (domain.StandItem, bool, error) {
	row, err := s.qr.GetStandItem(ctx, gen.GetStandItemParams{ProjectID: string(project), ItemID: id})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.StandItem{}, false, nil
	}
	if err != nil {
		return domain.StandItem{}, false, fmt.Errorf("get stand item %s/%s: %w", project, id, err)
	}
	item, err := standItemFromGen(row)
	return item, err == nil, err
}

// ListStandItems returns every stored item, oldest first.
func (s *Store) ListStandItems(ctx context.Context) ([]domain.StandItem, error) {
	rows, err := s.qr.ListStandItems(ctx)
	if err != nil {
		return nil, fmt.Errorf("list stand items: %w", err)
	}
	out := make([]domain.StandItem, 0, len(rows))
	for _, row := range rows {
		item, err := standItemFromGen(row)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, nil
}

// UpsertStandItem creates the item or replaces it, which also reopens it.
func (s *Store) UpsertStandItem(ctx context.Context, item domain.StandItem) (domain.StandItem, error) {
	options := item.Options
	if options == nil {
		options = []domain.StandOption{}
	}
	encoded, err := json.Marshal(options)
	if err != nil {
		return domain.StandItem{}, fmt.Errorf("encode stand options: %w", err)
	}
	confirm := int64(0)
	if item.Confirm {
		confirm = 1
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	row, err := s.qw.UpsertStandItem(ctx, gen.UpsertStandItemParams{
		ProjectID: string(item.ProjectID),
		ItemID:    item.ID,
		SessionID: string(item.SessionID),
		Grp:       string(item.Group),
		Title:     item.Title,
		Detail:    item.Detail,
		Who:       item.Who,
		Link:      item.Link,
		Options:   string(encoded),
		Command:   item.Command,
		Confirm:   confirm,
		CreatedAt: item.CreatedAt,
		UpdatedAt: item.UpdatedAt,
		Revision:  item.Revision,
	})
	if err != nil {
		return domain.StandItem{}, fmt.Errorf("upsert stand item %s/%s: %w", item.ProjectID, item.ID, err)
	}
	return standItemFromGen(row)
}

// SetStandItemOwner moves a version of an item to another orchestrator session
// without reopening it.
func (s *Store) SetStandItemOwner(ctx context.Context, project domain.ProjectID, id, revision string, session domain.SessionID) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetStandItemOwner(ctx, gen.SetStandItemOwnerParams{SessionID: string(session), ProjectID: string(project), ItemID: id, Revision: revision}); err != nil {
		return fmt.Errorf("move stand item %s/%s: %w", project, id, err)
	}
	return nil
}

// DeleteStandItem removes an item and reports whether it existed.
func (s *Store) DeleteStandItem(ctx context.Context, project domain.ProjectID, id string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.DeleteStandItem(ctx, gen.DeleteStandItemParams{ProjectID: string(project), ItemID: id})
	if err != nil {
		return false, fmt.Errorf("delete stand item %s/%s: %w", project, id, err)
	}
	return n > 0, nil
}

// DeleteUnansweredStandItemOfSession removes a session's item unless the owner
// already answered it.
func (s *Store) DeleteUnansweredStandItemOfSession(ctx context.Context, session domain.SessionID, id string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.DeleteUnansweredStandItemOfSession(ctx, gen.DeleteUnansweredStandItemOfSessionParams{SessionID: string(session), ItemID: id})
	if err != nil {
		return false, fmt.Errorf("close stand item %s of %s: %w", id, session, err)
	}
	return n > 0, nil
}

// AnswerStandItem records the owner's answer on one unanswered version of an
// item and returns the item as claimed. False means that version was already
// answered, was replaced, or is gone.
func (s *Store) AnswerStandItem(ctx context.Context, project domain.ProjectID, id, revision, answer string, at time.Time) (domain.StandItem, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	row, err := s.qw.AnswerStandItem(ctx, gen.AnswerStandItemParams{
		Answer: answer, AnsweredAt: sql.NullTime{Time: at, Valid: true}, ProjectID: string(project), ItemID: id, Revision: revision,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.StandItem{}, false, nil
	}
	if err != nil {
		return domain.StandItem{}, false, fmt.Errorf("answer stand item %s/%s: %w", project, id, err)
	}
	item, err := standItemFromGen(row)
	return item, err == nil, err
}

// ReopenStandItem takes back an answer that could not be delivered. It touches
// only that answer on that version, never a replacement's.
func (s *Store) ReopenStandItem(ctx context.Context, project domain.ProjectID, id, revision, answer string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.ReopenStandItem(ctx, gen.ReopenStandItemParams{ProjectID: string(project), ItemID: id, Revision: revision, Answer: answer}); err != nil {
		return fmt.Errorf("reopen stand item %s/%s: %w", project, id, err)
	}
	return nil
}

// MarkStandItemUnconfirmed keeps a claim whose delivery is not known.
func (s *Store) MarkStandItemUnconfirmed(ctx context.Context, project domain.ProjectID, id, revision, answer string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.MarkStandItemUnconfirmed(ctx, gen.MarkStandItemUnconfirmedParams{ProjectID: string(project), ItemID: id, Revision: revision, Answer: answer}); err != nil {
		return fmt.Errorf("mark stand item %s/%s unconfirmed: %w", project, id, err)
	}
	return nil
}

// ConfirmStandItem records that an answer on one version of an item arrived.
func (s *Store) ConfirmStandItem(ctx context.Context, project domain.ProjectID, id, revision, answer string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.ConfirmStandItem(ctx, gen.ConfirmStandItemParams{ProjectID: string(project), ItemID: id, Revision: revision, Answer: answer}); err != nil {
		return fmt.Errorf("confirm stand item %s/%s: %w", project, id, err)
	}
	return nil
}

// DeleteExpiredStandItem removes one answered version of an item and reports
// whether it was still there.
func (s *Store) DeleteExpiredStandItem(ctx context.Context, project domain.ProjectID, id, revision string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.DeleteExpiredStandItem(ctx, gen.DeleteExpiredStandItemParams{ProjectID: string(project), ItemID: id, Revision: revision})
	if err != nil {
		return false, fmt.Errorf("delete expired stand item %s/%s: %w", project, id, err)
	}
	return n > 0, nil
}

// SetStandItemAskedBy makes an item the card of the session's open question,
// named by askedID, at the given revision.
func (s *Store) SetStandItemAskedBy(ctx context.Context, project domain.ProjectID, id string, session domain.SessionID, askedID, question, revision string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetStandItemAskedBy(ctx, gen.SetStandItemAskedByParams{
		AskedBy: string(session), AskedID: askedID, AskedQuestion: question, Revision: revision, ProjectID: string(project), ItemID: id,
	}); err != nil {
		return fmt.Errorf("link stand item %s/%s to its question: %w", project, id, err)
	}
	return nil
}

// ClearStandItemsAskedBy records that the session's question is no longer open.
func (s *Store) ClearStandItemsAskedBy(ctx context.Context, session domain.SessionID) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.ClearStandItemsAskedBy(ctx, string(session)); err != nil {
		return fmt.Errorf("unlink stand items of %s: %w", session, err)
	}
	return nil
}

// ListAllOpenParkedAutopilotEvents returns every Autopilot parked item nobody
// handled yet, with the project of its run (empty for a projectless run).
func (s *Store) ListAllOpenParkedAutopilotEvents(ctx context.Context) ([]domain.AutopilotEvent, []domain.ProjectID, error) {
	rows, err := s.qr.ListAllOpenParkedAutopilotEvents(ctx)
	if err != nil {
		return nil, nil, fmt.Errorf("list all open parked autopilot events: %w", err)
	}
	events := make([]domain.AutopilotEvent, 0, len(rows))
	projects := make([]domain.ProjectID, 0, len(rows))
	for _, row := range rows {
		events = append(events, autopilotEventFromGen(gen.AutopilotEvent{
			ID: row.ID, RunID: row.RunID, SessionID: row.SessionID, Kind: row.Kind, Iteration: row.Iteration,
			Summary: row.Summary, Detail: row.Detail, CreatedAt: row.CreatedAt, ResolvedAt: row.ResolvedAt,
		}))
		projects = append(projects, domain.ProjectID(row.ProjectID.String))
	}
	return events, projects, nil
}

// ListPausedReviewRuns returns every usage-limit paused review pass, oldest first.
func (s *Store) ListPausedReviewRuns(ctx context.Context) ([]domain.ReviewRun, error) {
	rows, err := s.qr.ListPausedReviewRuns(ctx)
	if err != nil {
		return nil, fmt.Errorf("list paused review runs: %w", err)
	}
	out := make([]domain.ReviewRun, 0, len(rows))
	for _, row := range rows {
		out = append(out, reviewRunFromRow(row))
	}
	return out, nil
}

func standItemFromGen(row gen.StandItem) (domain.StandItem, error) {
	var options []domain.StandOption
	if err := json.Unmarshal([]byte(row.Options), &options); err != nil {
		return domain.StandItem{}, fmt.Errorf("decode stand options of %s/%s: %w", row.ProjectID, row.ItemID, err)
	}
	return domain.StandItem{
		ProjectID:     domain.ProjectID(row.ProjectID),
		ID:            row.ItemID,
		SessionID:     domain.SessionID(row.SessionID),
		Group:         domain.StandGroup(row.Grp),
		Title:         row.Title,
		Detail:        row.Detail,
		Who:           row.Who,
		Link:          row.Link,
		Options:       options,
		Command:       row.Command,
		Confirm:       row.Confirm != 0,
		Answer:        row.Answer,
		AnsweredAt:    timeFromNull(row.AnsweredAt),
		CreatedAt:     row.CreatedAt,
		UpdatedAt:     row.UpdatedAt,
		Revision:      row.Revision,
		AskedBy:       domain.SessionID(row.AskedBy),
		AskedID:       row.AskedID,
		AskedQuestion: row.AskedQuestion,
		Unconfirmed:   row.Unconfirmed != 0,
	}, nil
}
