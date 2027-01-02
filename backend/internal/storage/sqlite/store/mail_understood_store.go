package store

import (
	"context"
	"database/sql"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// AddMailUnderstood queues a mail (already filtered) for the next run. A mail that
// is already queued or understood stays as it is.
func (s *Store) AddMailUnderstood(ctx context.Context, u domain.MailUnderstood) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.writeDB.ExecContext(ctx,
		`INSERT OR IGNORE INTO mail_understood (account_id, message_id, sender, subject, snippet, received_at) VALUES (?, ?, ?, ?, ?, ?)`,
		u.AccountID, u.MessageID, u.Sender, u.Subject, u.Snippet, mailStamp(u.ReceivedAt)); err != nil {
		return fmt.Errorf("queue mail to understand: %w", err)
	}
	return nil
}

// PendingMailUnderstood returns the mails waiting for a run, oldest first.
func (s *Store) PendingMailUnderstood(ctx context.Context, limit int) ([]domain.MailUnderstood, error) {
	return s.queryMailUnderstood(ctx,
		`SELECT account_id, message_id, sender, subject, snippet, received_at, category, summary FROM mail_understood WHERE category = '' ORDER BY received_at LIMIT ?`, limit)
}

// ListMailUnderstood returns the understood mails received since a moment, newest first.
func (s *Store) ListMailUnderstood(ctx context.Context, since time.Time) ([]domain.MailUnderstood, error) {
	return s.queryMailUnderstood(ctx,
		`SELECT account_id, message_id, sender, subject, snippet, received_at, category, summary FROM mail_understood WHERE category <> '' AND received_at >= ? ORDER BY received_at DESC`, mailStamp(since))
}

func (s *Store) queryMailUnderstood(ctx context.Context, query string, arg any) ([]domain.MailUnderstood, error) {
	rows, err := s.readDB.QueryContext(ctx, query, arg)
	if err != nil {
		return nil, fmt.Errorf("list understood mail: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []domain.MailUnderstood
	for rows.Next() {
		var u domain.MailUnderstood
		var at, cat string
		if err := rows.Scan(&u.AccountID, &u.MessageID, &u.Sender, &u.Subject, &u.Snippet, &at, &cat, &u.Summary); err != nil {
			return nil, fmt.Errorf("scan understood mail: %w", err)
		}
		u.ReceivedAt, u.Category = mailTime(at), domain.MailCategory(cat)
		out = append(out, u)
	}
	return out, rows.Err()
}

// SaveMailUnderstood stores the result for a queued mail and clears its snippet.
func (s *Store) SaveMailUnderstood(ctx context.Context, account, message string, category domain.MailCategory, summary string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	// The first lines are cleared with secure_delete on, so they are overwritten in the
	// file and not left behind as readable text.
	return s.eraseMail(ctx, true, func(conn *sql.Conn) error {
		if _, err := conn.ExecContext(ctx,
			`UPDATE mail_understood SET category = ?, summary = ?, snippet = '' WHERE account_id = ? AND message_id = ?`,
			string(category), summary, account, message); err != nil {
			return fmt.Errorf("save understood mail: %w", err)
		}
		return nil
	})
}

// ClearMailUnderstood removes every queued and understood mail (the switch went off).
func (s *Store) ClearMailUnderstood(ctx context.Context) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.eraseMail(ctx, true, func(conn *sql.Conn) error {
		if _, err := conn.ExecContext(ctx, `DELETE FROM mail_understood`); err != nil {
			return fmt.Errorf("clear understood mail: %w", err)
		}
		return nil
	})
}

// DropStaleMailUnderstood removes mails that waited for a run too long and results
// that are past the few days they are shown.
func (s *Store) DropStaleMailUnderstood(ctx context.Context, pendingBefore, doneBefore time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.eraseMail(ctx, false, func(conn *sql.Conn) error {
		if _, err := conn.ExecContext(ctx,
			`DELETE FROM mail_understood WHERE (category = '' AND received_at < ?) OR (category <> '' AND received_at < ?)`,
			mailStamp(pendingBefore), mailStamp(doneBefore)); err != nil {
			return fmt.Errorf("drop stale mail: %w", err)
		}
		return nil
	})
}
