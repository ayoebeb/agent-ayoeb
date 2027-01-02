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
		Category:  string(item.Category),
		DueDate:   item.Due,
		CreatedAt: item.CreatedAt,
		UpdatedAt: item.UpdatedAt,
		Revision:  item.Revision,

		SourceSessionID: string(item.SourceSessionID),
		SourceTurnID:    item.SourceTurnID,
	})
	if err != nil {
		return domain.StandItem{}, fmt.Errorf("upsert stand item %s/%s: %w", item.ProjectID, item.ID, err)
	}
	return standItemFromGen(row)
}

// RunningConversationTurnID is the turn running in a session's chat, or empty:
// a terminal session has none.
func (s *Store) RunningConversationTurnID(ctx context.Context, session domain.SessionID) (string, error) {
	conversation, err := s.ConversationForSession(ctx, session)
	if errors.Is(err, ErrConversationNotFound) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	id, err := s.qr.SelectRunningConversationTurnID(ctx, conversation.ID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("select running turn of %s: %w", session, err)
	}
	return id, nil
}

// SessionHoldingConversationTurn is the session whose chat holds the turn now,
// or empty when the turn is gone.
func (s *Store) SessionHoldingConversationTurn(ctx context.Context, turnID string) (domain.SessionID, error) {
	session, err := s.qr.SelectSessionHoldingConversationTurn(ctx, turnID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("select session of turn %s: %w", turnID, err)
	}
	if session == nil {
		return "", nil
	}
	return *session, nil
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

// TouchStandItem records when the user kept one version, and reports whether
// that version is still there.
func (s *Store) TouchStandItem(ctx context.Context, project domain.ProjectID, id, revision string, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.TouchStandItem(ctx, gen.TouchStandItemParams{
		ProjectID: string(project), ItemID: id, Revision: revision, KeptAt: sql.NullTime{Time: at, Valid: true},
	})
	if err != nil {
		return false, fmt.Errorf("touch stand item %s/%s: %w", project, id, err)
	}
	return rows > 0, nil
}

// SetStandItemFiling stores the category, due day and owner of one version, and
// reports whether that version is still there.
func (s *Store) SetStandItemFiling(ctx context.Context, item domain.StandItem) (domain.StandItem, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	row, err := s.qw.SetStandItemFiling(ctx, gen.SetStandItemFilingParams{
		ProjectID: string(item.ProjectID), ItemID: item.ID, Revision: item.Revision,
		SessionID: string(item.SessionID), Category: string(item.Category), DueDate: item.Due,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.StandItem{}, false, nil
	}
	if err != nil {
		return domain.StandItem{}, false, fmt.Errorf("file stand item %s/%s: %w", item.ProjectID, item.ID, err)
	}
	stored, err := standItemFromGen(row)
	return stored, err == nil, err
}

// DeleteStandItem removes one version of an item and reports whether it was
// still there.
func (s *Store) DeleteStandItem(ctx context.Context, project domain.ProjectID, id, revision string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.DeleteStandItem(ctx, gen.DeleteStandItemParams{ProjectID: string(project), ItemID: id, Revision: revision})
	if err != nil {
		return false, fmt.Errorf("delete stand item %s/%s: %w", project, id, err)
	}
	return n > 0, nil
}

// EraseStandItem is DeleteStandItem for a card that holds mail text (sender names):
// the row is overwritten with zeros in the file and the write-ahead log is truncated,
// so the text is gone from ao.db and ao.db-wal and not only marked free.
func (s *Store) EraseStandItem(ctx context.Context, project domain.ProjectID, id, revision string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var n int64
	err := s.eraseMail(ctx, true, func(conn *sql.Conn) error {
		res, err := conn.ExecContext(ctx, `DELETE FROM stand_items WHERE project_id = ? AND item_id = ? AND revision = ?`, string(project), id, revision)
		if err != nil {
			return fmt.Errorf("erase stand item %s/%s: %w", project, id, err)
		}
		n, _ = res.RowsAffected()
		return nil
	})
	return n > 0, err
}

// ClaimStandItem takes one unanswered version of an item for the send that
// holds token, and returns the item as claimed. False means that version was
// already claimed, was replaced, or is gone.
func (s *Store) ClaimStandItem(ctx context.Context, project domain.ProjectID, id, revision, token, answer string, at time.Time) (domain.StandItem, bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	row, err := s.qw.ClaimStandItem(ctx, gen.ClaimStandItemParams{
		Answer: answer, AnsweredAt: sql.NullTime{Time: at, Valid: true}, ClaimToken: token,
		ProjectID: string(project), ItemID: id, Revision: revision,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return domain.StandItem{}, false, nil
	}
	if err != nil {
		return domain.StandItem{}, false, fmt.Errorf("claim stand item %s/%s: %w", project, id, err)
	}
	item, err := standItemFromGen(row)
	return item, err == nil, err
}

// AcceptStandClaim closes the card: the send path accepted this claim's answer.
// False means the version was replaced meanwhile.
func (s *Store) AcceptStandClaim(ctx context.Context, project domain.ProjectID, id, revision, token string) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n, err := s.qw.AcceptStandClaim(ctx, gen.AcceptStandClaimParams{ProjectID: string(project), ItemID: id, Revision: revision, ClaimToken: token})
	if err != nil {
		return false, fmt.Errorf("accept answer on stand item %s/%s: %w", project, id, err)
	}
	return n > 0, nil
}

// ReleaseStandClaim reopens the card: nothing of this claim was sent.
func (s *Store) ReleaseStandClaim(ctx context.Context, project domain.ProjectID, id, revision, token string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.ReleaseStandClaim(ctx, gen.ReleaseStandClaimParams{ProjectID: string(project), ItemID: id, Revision: revision, ClaimToken: token}); err != nil {
		return fmt.Errorf("release stand item %s/%s: %w", project, id, err)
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
		ProjectID:       domain.ProjectID(row.ProjectID),
		ID:              row.ItemID,
		SessionID:       domain.SessionID(row.SessionID),
		Group:           domain.StandGroup(row.Grp),
		Title:           row.Title,
		Detail:          row.Detail,
		Who:             row.Who,
		Link:            row.Link,
		Options:         options,
		Command:         row.Command,
		Confirm:         row.Confirm != 0,
		Category:        domain.StandCategory(row.Category),
		Due:             row.DueDate,
		SourceSessionID: domain.SessionID(row.SourceSessionID),
		SourceTurnID:    row.SourceTurnID,
		Answer:          row.Answer,
		AnsweredAt:      timeFromNull(row.AnsweredAt),
		KeptAt:          timeFromNull(row.KeptAt),
		CreatedAt:       row.CreatedAt,
		UpdatedAt:       row.UpdatedAt,
		Revision:        row.Revision,
		Unconfirmed:     row.Unconfirmed != 0,
	}, nil
}
