package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func mailStamp(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func mailTime(s string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, s)
	return t
}

// GetMailSettings returns the mail settings; a fresh install has none and gets the defaults.
func (s *Store) GetMailSettings(ctx context.Context) (domain.MailSettings, error) {
	var out domain.MailSettings
	var notify, understand int
	var updated string
	err := s.readDB.QueryRowContext(ctx,
		`SELECT client_id, client_secret_sealed, notify_sender, understand_mail, updated_at FROM mail_settings WHERE id = 1`).
		Scan(&out.ClientID, &out.ClientSecretSealed, &notify, &understand, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.MailSettings{NotifySender: true}, nil
	}
	if err != nil {
		return domain.MailSettings{}, fmt.Errorf("read mail settings: %w", err)
	}
	out.NotifySender = notify != 0
	out.UnderstandMail = understand != 0
	out.UpdatedAt = mailTime(updated)
	return out, nil
}

// SaveMailSettings replaces the mail settings.
func (s *Store) SaveMailSettings(ctx context.Context, in domain.MailSettings) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	notify, understand := 0, 0
	if in.NotifySender {
		notify = 1
	}
	if in.UnderstandMail {
		understand = 1
	}
	if _, err := s.writeDB.ExecContext(ctx,
		`INSERT INTO mail_settings (id, client_id, client_secret_sealed, notify_sender, understand_mail, updated_at) VALUES (1, ?, ?, ?, ?, ?)
		 ON CONFLICT (id) DO UPDATE SET client_id = excluded.client_id, client_secret_sealed = excluded.client_secret_sealed,
		   notify_sender = excluded.notify_sender, understand_mail = excluded.understand_mail, updated_at = excluded.updated_at`,
		in.ClientID, in.ClientSecretSealed, notify, understand, mailStamp(in.UpdatedAt)); err != nil {
		return fmt.Errorf("save mail settings: %w", err)
	}
	return nil
}

const mailAccountColumns = `id, email, refresh_sealed, history_id, status, status_note, created_at, checked_at`

func scanMailAccount(row interface{ Scan(...any) error }) (domain.MailAccount, error) {
	var a domain.MailAccount
	var status, created string
	var checked sql.NullString
	if err := row.Scan(&a.ID, &a.Email, &a.RefreshSealed, &a.HistoryID, &status, &a.StatusNote, &created, &checked); err != nil {
		return domain.MailAccount{}, err
	}
	a.Status = domain.MailAccountStatus(status)
	a.CreatedAt = mailTime(created)
	if checked.Valid {
		a.CheckedAt = mailTime(checked.String)
	}
	return a, nil
}

// ListMailAccounts returns every connected mailbox, oldest first.
func (s *Store) ListMailAccounts(ctx context.Context) ([]domain.MailAccount, error) {
	rows, err := s.readDB.QueryContext(ctx, `SELECT `+mailAccountColumns+` FROM mail_accounts ORDER BY created_at, id`)
	if err != nil {
		return nil, fmt.Errorf("list mail accounts: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []domain.MailAccount
	for rows.Next() {
		a, err := scanMailAccount(rows)
		if err != nil {
			return nil, fmt.Errorf("scan mail account: %w", err)
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// GetMailAccount returns one mailbox.
func (s *Store) GetMailAccount(ctx context.Context, id string) (domain.MailAccount, bool, error) {
	a, err := scanMailAccount(s.readDB.QueryRowContext(ctx, `SELECT `+mailAccountColumns+` FROM mail_accounts WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return domain.MailAccount{}, false, nil
	}
	if err != nil {
		return domain.MailAccount{}, false, fmt.Errorf("read mail account: %w", err)
	}
	return a, true, nil
}

// SaveMailAccount adds a mailbox, or signs an existing one in again (same id):
// the stored sign-in is replaced and the state is ok.
func (s *Store) SaveMailAccount(ctx context.Context, a domain.MailAccount) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.writeDB.ExecContext(ctx,
		`INSERT INTO mail_accounts (id, email, refresh_sealed, history_id, status, status_note, created_at)
		 VALUES (?, ?, ?, ?, 'ok', '', ?)
		 ON CONFLICT (id) DO UPDATE SET email = excluded.email, refresh_sealed = excluded.refresh_sealed,
		   status = 'ok', status_note = ''`,
		a.ID, a.Email, a.RefreshSealed, a.HistoryID, mailStamp(a.CreatedAt)); err != nil {
		return fmt.Errorf("save mail account: %w", err)
	}
	return nil
}

// SetMailAccountState records where reading stopped and whether the sign-in still works.
func (s *Store) SetMailAccountState(ctx context.Context, id, historyID string, status domain.MailAccountStatus, note string, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.writeDB.ExecContext(ctx,
		`UPDATE mail_accounts SET history_id = ?, status = ?, status_note = ?, checked_at = ? WHERE id = ?`,
		historyID, string(status), note, mailStamp(at), id); err != nil {
		return fmt.Errorf("update mail account: %w", err)
	}
	return nil
}

// DeleteMailAccount removes a mailbox and everything kept for it.
func (s *Store) DeleteMailAccount(ctx context.Context, id string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.eraseMail(ctx, true, func(conn *sql.Conn) error {
		if _, err := conn.ExecContext(ctx, `DELETE FROM mail_accounts WHERE id = ?`, id); err != nil {
			return fmt.Errorf("delete mail account: %w", err)
		}
		return nil
	})
}

// WipeMail removes every mailbox, everything kept for them, and the client settings.
func (s *Store) WipeMail(ctx context.Context) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	// The rows are overwritten in the file and the log is truncated, so the text of
	// the mail is gone from ao.db and ao.db-wal, not only marked free.
	return s.eraseMail(ctx, true, func(conn *sql.Conn) error {
		tx, err := conn.BeginTx(ctx, nil)
		if err != nil {
			return fmt.Errorf("wipe mail: %w", err)
		}
		defer func() { _ = tx.Rollback() }()
		for _, table := range []string{"mail_answers", "mail_understood", "mail_kept", "mail_seen", "mail_threads", "mail_accounts", "mail_settings"} {
			//nolint:gosec // table names come from the fixed list above
			if _, err := tx.ExecContext(ctx, `DELETE FROM `+table); err != nil {
				return fmt.Errorf("wipe mail %s: %w", table, err)
			}
		}
		return tx.Commit()
	})
}

// AddMailSent records the owner's mails: a thread with one of them is followed, and
// only mail after the latest of them in it is an answer.
func (s *Store) AddMailSent(ctx context.Context, account string, sent []domain.MailSent, at time.Time) error {
	if len(sent) == 0 {
		return nil
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("add mail sent: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	for _, m := range sent {
		if _, err := tx.ExecContext(ctx, `INSERT INTO mail_threads (account_id, thread_id, created_at, sent_ms) VALUES (?, ?, ?, ?)
			ON CONFLICT(account_id, thread_id) DO UPDATE SET sent_ms = MAX(sent_ms, excluded.sent_ms)`,
			account, m.ThreadID, mailStamp(at), m.At.UnixMilli()); err != nil {
			return fmt.Errorf("add mail sent: %w", err)
		}
	}
	return tx.Commit()
}

// AddMailAnswer keeps an answer the phone could not be told about.
func (s *Store) AddMailAnswer(ctx context.Context, a domain.MailAnswer) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.writeDB.ExecContext(ctx, `INSERT OR IGNORE INTO mail_answers (account_id, message_id, thread_id, who, at_ms) VALUES (?, ?, ?, ?, ?)`,
		a.AccountID, a.MessageID, a.ThreadID, a.Who, a.At.UnixMilli()); err != nil {
		return fmt.Errorf("add mail answer: %w", err)
	}
	return nil
}

// ListMailAnswers returns the kept answers, oldest first.
func (s *Store) ListMailAnswers(ctx context.Context) ([]domain.MailAnswer, error) {
	rows, err := s.readDB.QueryContext(ctx, `SELECT account_id, message_id, thread_id, who, at_ms FROM mail_answers ORDER BY at_ms, message_id`)
	if err != nil {
		return nil, fmt.Errorf("list mail answers: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []domain.MailAnswer
	for rows.Next() {
		var a domain.MailAnswer
		var ms int64
		if err := rows.Scan(&a.AccountID, &a.MessageID, &a.ThreadID, &a.Who, &ms); err != nil {
			return nil, fmt.Errorf("read mail answer: %w", err)
		}
		a.At = time.UnixMilli(ms)
		out = append(out, a)
	}
	return out, rows.Err()
}

// DeleteMailAnswers forgets the answers in one thread that came before the owner's
// own mail (upTo), and says how many went.
func (s *Store) DeleteMailAnswers(ctx context.Context, account, thread string, upTo time.Time) (int, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	var n int64
	err := s.eraseMail(ctx, false, func(conn *sql.Conn) error {
		res, err := conn.ExecContext(ctx, `DELETE FROM mail_answers WHERE account_id = ? AND thread_id = ? AND at_ms <= ?`, account, thread, upTo.UnixMilli())
		if err != nil {
			return fmt.Errorf("delete mail answers: %w", err)
		}
		n, _ = res.RowsAffected()
		return nil
	})
	return int(n), err
}

// ClearMailAnswers forgets every kept answer (the owner closed the card).
func (s *Store) ClearMailAnswers(ctx context.Context) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.eraseMail(ctx, false, func(conn *sql.Conn) error {
		if _, err := conn.ExecContext(ctx, `DELETE FROM mail_answers`); err != nil {
			return fmt.Errorf("clear mail answers: %w", err)
		}
		return nil
	})
}

// MailThreadSent says whether the owner has a mail in this thread and when the
// latest one was sent (the zero time when that is not known).
func (s *Store) MailThreadSent(ctx context.Context, account, thread string) (time.Time, bool, error) {
	var ms int64
	err := s.readDB.QueryRowContext(ctx, `SELECT sent_ms FROM mail_threads WHERE account_id = ? AND thread_id = ?`, account, thread).Scan(&ms)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, false, nil
	}
	if err != nil {
		return time.Time{}, false, fmt.Errorf("read mail thread: %w", err)
	}
	if ms == 0 {
		return time.Time{}, true, nil
	}
	return time.UnixMilli(ms), true, nil
}

// ClaimMailMessage records that a mail was looked at. It returns false when it
// had been looked at before, so nothing repeats. notified says whether a notice
// was given for it.
func (s *Store) ClaimMailMessage(ctx context.Context, account, message string, notified bool, at time.Time) (bool, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	n := 0
	if notified {
		n = 1
	}
	res, err := s.writeDB.ExecContext(ctx, `INSERT OR IGNORE INTO mail_seen (account_id, message_id, seen_at, notified) VALUES (?, ?, ?, ?)`,
		account, message, mailStamp(at), n)
	if err != nil {
		return false, fmt.Errorf("record mail seen: %w", err)
	}
	rows, _ := res.RowsAffected()
	return rows > 0, nil
}

// MailNoticesSince counts the notices given since a moment.
func (s *Store) MailNoticesSince(ctx context.Context, since time.Time) (int, error) {
	var n int
	if err := s.readDB.QueryRowContext(ctx, `SELECT COUNT(*) FROM mail_seen WHERE notified = 1 AND seen_at >= ?`, mailStamp(since)).Scan(&n); err != nil {
		return 0, fmt.Errorf("count mail notices: %w", err)
	}
	return n, nil
}

// AddMailKept keeps an Updates mail as sender and subject.
func (s *Store) AddMailKept(ctx context.Context, k domain.MailKept) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if _, err := s.writeDB.ExecContext(ctx,
		`INSERT OR IGNORE INTO mail_kept (account_id, message_id, sender, subject, received_at) VALUES (?, ?, ?, ?, ?)`,
		k.AccountID, k.MessageID, k.Sender, k.Subject, mailStamp(k.ReceivedAt)); err != nil {
		return fmt.Errorf("keep mail: %w", err)
	}
	return nil
}

// ListMailKept returns the kept Updates mails received since a moment, newest first.
func (s *Store) ListMailKept(ctx context.Context, since time.Time) ([]domain.MailKept, error) {
	rows, err := s.readDB.QueryContext(ctx,
		`SELECT account_id, message_id, sender, subject, received_at FROM mail_kept WHERE received_at >= ? ORDER BY received_at DESC`, mailStamp(since))
	if err != nil {
		return nil, fmt.Errorf("list kept mail: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []domain.MailKept
	for rows.Next() {
		var k domain.MailKept
		var at string
		if err := rows.Scan(&k.AccountID, &k.MessageID, &k.Sender, &k.Subject, &at); err != nil {
			return nil, fmt.Errorf("scan kept mail: %w", err)
		}
		k.ReceivedAt = mailTime(at)
		out = append(out, k)
	}
	return out, rows.Err()
}

// PruneMail forgets what is older than the cutoff: seen ids and kept mails, and
// threads where the owner's latest mail is older than threadsBefore.
func (s *Store) PruneMail(ctx context.Context, before, threadsBefore time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.eraseMail(ctx, false, func(conn *sql.Conn) error {
		for _, q := range []string{`DELETE FROM mail_seen WHERE seen_at < ?`, `DELETE FROM mail_kept WHERE received_at < ?`, `DELETE FROM mail_understood WHERE received_at < ?`} {
			if _, err := conn.ExecContext(ctx, q, mailStamp(before)); err != nil {
				return fmt.Errorf("prune mail: %w", err)
			}
		}
		if _, err := conn.ExecContext(ctx, `DELETE FROM mail_answers WHERE at_ms < ?`, before.UnixMilli()); err != nil {
			return fmt.Errorf("prune mail answers: %w", err)
		}
		// A thread from before the column existed (no time known) goes by when it was learned.
		if _, err := conn.ExecContext(ctx, `DELETE FROM mail_threads WHERE (sent_ms > 0 AND sent_ms < ?) OR (sent_ms = 0 AND created_at < ?)`,
			threadsBefore.UnixMilli(), mailStamp(threadsBefore)); err != nil {
			return fmt.Errorf("prune mail threads: %w", err)
		}
		return nil
	})
}
