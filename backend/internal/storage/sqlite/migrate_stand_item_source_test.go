package sqlite

import "testing"

// A card from before sources were recorded keeps its content and has none.
func TestMigration20261201150000000KeepsStandItemsWithoutASource(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 20261130181506588)
	mustExec(t, db, `PRAGMA foreign_keys = OFF`)
	mustExec(t, db, `INSERT INTO stand_items (project_id, item_id, session_id, grp, title, created_at, updated_at, revision)
		VALUES ('mer', 'merge-42', 'mer-1', 'you', 'Merge?', '2026-11-30 12:00:00', '2026-11-30 12:00:00', 'rev-1')`)

	upTo(t, db, 20261201150000000)

	var title, session, turn string
	if err := db.QueryRow(`SELECT title, source_session_id, source_turn_id FROM stand_items WHERE item_id = 'merge-42'`).Scan(&title, &session, &turn); err != nil {
		t.Fatalf("read migrated item: %v", err)
	}
	if title != "Merge?" || session != "" || turn != "" {
		t.Fatalf("migrated item = (%q, %q, %q), want the title and no source", title, session, turn)
	}
}
