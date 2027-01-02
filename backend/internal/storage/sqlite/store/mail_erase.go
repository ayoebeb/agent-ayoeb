package store

import (
	"context"
	"database/sql"
	"fmt"
)

// eraseMail runs fn on the writer connection with secure_delete on, so the text of
// deleted or cleared mail rows is overwritten with zeros in the database file and
// not just marked free. It is only switched on for the writes that remove mail, never
// for the whole database (which is large and busy). With truncate set, it then
// checkpoints and truncates the write-ahead log, which still holds older copies of
// the rows. The caller holds writeMu; the writer is a single connection, so the
// pragma cannot reach any other write.
func (s *Store) eraseMail(ctx context.Context, truncate bool, fn func(conn *sql.Conn) error) error {
	conn, err := s.writeDB.Conn(ctx)
	if err != nil {
		return fmt.Errorf("erase mail: %w", err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := conn.ExecContext(ctx, `PRAGMA secure_delete = ON`); err != nil {
		return fmt.Errorf("erase mail: secure_delete: %w", err)
	}
	// Whatever happens, the connection goes back without the pragma.
	defer func() { _, _ = conn.ExecContext(context.WithoutCancel(ctx), `PRAGMA secure_delete = OFF`) }()
	if err := fn(conn); err != nil {
		return err
	}
	if truncate {
		// Best effort: a reader that is busy can stop the log from being truncated,
		// and the next checkpoint does it.
		var busy, logFrames, moved int
		_ = conn.QueryRowContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &logFrames, &moved)
	}
	return nil
}
