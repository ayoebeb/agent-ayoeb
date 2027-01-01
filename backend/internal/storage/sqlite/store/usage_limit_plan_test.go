package store_test

import (
	"database/sql"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// The usage-limit watcher runs ListLimitStopCandidates every few seconds. Most
// turns succeeded, so it must find the failed ones through the partial index
// and never scan the whole conversation_turns table (which holds every prompt
// and reply). The SQL is read from the sqlc source so the test follows it.
func TestListLimitStopCandidatesDoesNotScanAllTurns(t *testing.T) {
	src, err := os.ReadFile(filepath.Join("..", "queries", "usage_limit.sql"))
	if err != nil {
		t.Fatal(err)
	}
	text := strings.ReplaceAll(string(src), "\r\n", "\n")
	_, after, ok := strings.Cut(text, "-- name: ListLimitStopCandidates :many")
	if !ok {
		t.Fatal("query ListLimitStopCandidates not found")
	}
	query, _, _ := strings.Cut(after, ";\n")
	query = regexp.MustCompile(`(?m)^--.*$`).ReplaceAllString(query, "")
	query = strings.ReplaceAll(query, "sqlc.arg(completed_since)", "?1")

	dataDir := t.TempDir()
	_ = sqlitetest.MustOpenAt(t, dataDir)
	raw, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "ao.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = raw.Close() })
	since := time.Now().Add(-time.Hour).UTC()
	rows, err := raw.Query("EXPLAIN QUERY PLAN "+query, since)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	usesIndex := 0
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(detail, "SCAN turns") {
			if !strings.Contains(detail, "idx_conversation_turns_failed") {
				t.Fatalf("turns are scanned without the failed-turn index: %s", detail)
			}
			usesIndex++
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if usesIndex != 2 {
		t.Fatalf("want both halves of the query to read turns through idx_conversation_turns_failed, got %d", usesIndex)
	}
}
