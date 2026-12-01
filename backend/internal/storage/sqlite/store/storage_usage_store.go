package store

import (
	"context"
	"database/sql"
	"fmt"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// storageSampleRows is how many rows the size of a table is estimated from.
const storageSampleRows = 500

// StorageUsage reads how big the database's tables are, for the disk report.
// It is a cheap read: a row count per table and an average row length from a
// sample, on the reader pool. Indexes are not included.
func (s *Store) StorageUsage(ctx context.Context) (domain.StorageUsage, error) {
	var usage domain.StorageUsage
	var pageSize, freePages int64
	if err := s.readDB.QueryRowContext(ctx, "PRAGMA page_size").Scan(&pageSize); err != nil {
		return usage, fmt.Errorf("storage usage: page size: %w", err)
	}
	if err := s.readDB.QueryRowContext(ctx, "PRAGMA freelist_count").Scan(&freePages); err != nil {
		return usage, fmt.Errorf("storage usage: free pages: %w", err)
	}
	usage.FreeBytes = pageSize * freePages

	// Virtual tables keep their data in shadow tables, which are listed too.
	names, err := queryStrings(ctx, s.readDB,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'")
	if err != nil {
		return usage, fmt.Errorf("storage usage: list tables: %w", err)
	}
	for _, name := range names {
		table, err := s.tableUsage(ctx, name)
		if err != nil {
			return usage, fmt.Errorf("storage usage: table %s: %w", name, err)
		}
		usage.Tables = append(usage.Tables, table)
	}
	slices.SortFunc(usage.Tables, func(a, b domain.StorageTable) int {
		switch {
		case a.ApproxBytes != b.ApproxBytes:
			if a.ApproxBytes > b.ApproxBytes {
				return -1
			}
			return 1
		default:
			return strings.Compare(a.Name, b.Name)
		}
	})
	return usage, nil
}

// quoteIdentifier quotes a name read from the schema itself.
func quoteIdentifier(name string) string { return `"` + strings.ReplaceAll(name, `"`, `""`) + `"` }

func (s *Store) tableUsage(ctx context.Context, name string) (domain.StorageTable, error) {
	table := domain.StorageTable{Name: name}
	quoted := quoteIdentifier(name)
	// #nosec G202 -- the identifier comes from sqlite_master and is quoted.
	if err := s.readDB.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+quoted).Scan(&table.Rows); err != nil {
		return table, err
	}
	if table.Rows == 0 {
		return table, nil
	}
	columns, err := queryStrings(ctx, s.readDB, "SELECT name FROM pragma_table_info(?)", name)
	if err != nil || len(columns) == 0 {
		return table, err
	}
	lengths := make([]string, len(columns))
	for i, column := range columns {
		lengths[i] = "ifnull(length(CAST(" + quoteIdentifier(column) + " AS BLOB)), 0)"
	}
	sample := "SELECT " + strings.Join(lengths, " + ") + " AS bytes FROM " + quoted
	average := func(order string) (float64, error) {
		var value sql.NullFloat64
		// #nosec G202 -- identifiers come from the schema and are quoted.
		query := fmt.Sprintf("SELECT AVG(bytes) FROM (%s%s LIMIT %d)", sample, order, storageSampleRows)
		err := s.readDB.QueryRowContext(ctx, query).Scan(&value)
		return value.Float64, err
	}
	// The newest rows describe a growing table best; a table without rowid
	// has none to order by.
	bytes, err := average(" ORDER BY rowid DESC")
	if err != nil {
		bytes, err = average("")
	}
	table.ApproxBytes = int64(bytes * float64(table.Rows))
	return table, err
}

func queryStrings(ctx context.Context, db *sql.DB, query string, args ...any) ([]string, error) {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var values []string
	for rows.Next() {
		var value string
		if err := rows.Scan(&value); err != nil {
			return nil, err
		}
		values = append(values, value)
	}
	return values, rows.Err()
}
