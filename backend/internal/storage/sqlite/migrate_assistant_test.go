package sqlite

import (
	"fmt"
	"testing"
)

// The assistant has no project, so stand_items loses its foreign key to projects.
// Existing cards must survive the table rebuild, the reserved assistant project
// must be storable, and removing a project must still remove its cards.
func TestAssistantMigrationKeepsStandItemsAndDropsTheProjectKey(t *testing.T) {
	const before, version = 20270101070426698, 20270101150000000
	db := openMigratedDatabaseCopy(t, before)
	if _, err := db.Exec(`INSERT INTO projects (id, path, registered_at) VALUES ('shop', '/tmp/shop', '2027-01-01T00:00:00Z')`); err != nil {
		t.Fatalf("seed project: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO stand_items (project_id, item_id, session_id, grp, title, created_at, updated_at, revision, category, due_date)
		VALUES ('shop', 'merge', 's1', 'you', 'Merge?', '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z', 'r1', 'decide', '2027-02-01')`); err != nil {
		t.Fatalf("seed stand item: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO stand_items (project_id, item_id, session_id, grp, title, created_at, updated_at)
		VALUES ('__assistant__', 'x', 's2', 'you', 'Kaart', '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z')`); err == nil {
		t.Fatal("before the migration a card without a project row must be refused")
	}

	upTo(t, db, version)

	var title, revision, category, due string
	if err := db.QueryRow(`SELECT title, revision, category, due_date FROM stand_items WHERE project_id = 'shop' AND item_id = 'merge'`).
		Scan(&title, &revision, &category, &due); err != nil || title != "Merge?" || revision != "r1" || category != "decide" || due != "2027-02-01" {
		t.Fatalf("the existing card must survive: %q %q %q %q, %v", title, revision, category, due, err)
	}
	if _, err := db.Exec(`INSERT INTO stand_items (project_id, item_id, session_id, grp, title, created_at, updated_at)
		VALUES ('__assistant__', 'x', 's2', 'you', 'Kaart', '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z')`); err != nil {
		t.Fatalf("the assistant's reserved project must be storable: %v", err)
	}
	if _, err := db.Exec(`DELETE FROM projects WHERE id = 'shop'`); err != nil {
		t.Fatalf("delete project: %v", err)
	}
	var left int
	if err := db.QueryRow(`SELECT COUNT(*) FROM stand_items WHERE project_id = 'shop'`).Scan(&left); err != nil || left != 0 {
		t.Fatalf("a removed project must still take its cards with it: %d, %v", left, err)
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM stand_items WHERE project_id = '__assistant__'`).Scan(&left); err != nil || left != 1 {
		t.Fatalf("the assistant's card must stay: %d, %v", left, err)
	}
	for _, table := range []string{"assistant_settings", "assistant_notes", "assistant_handoffs", "assistant_runs"} {
		if err := db.QueryRow(`SELECT COUNT(*) FROM ` + table).Scan(&left); err != nil {
			t.Fatalf("table %s missing: %v", table, err)
		}
	}
}

// A filled database: cards in every state (open, answered, kept, claimed, with
// options, commands, sources) must come out of the rebuild exactly as they went
// in, in every column.
func TestAssistantMigrationKeepsEveryColumnOfEveryCard(t *testing.T) {
	const before, version = 20270101070426698, 20270101150000000
	db := openMigratedDatabaseCopy(t, before)
	for _, id := range []string{"shop", "books"} {
		if _, err := db.Exec(`INSERT INTO projects (id, path, registered_at) VALUES (?, ?, '2027-01-01T00:00:00Z')`, id, "/tmp/"+id); err != nil {
			t.Fatalf("seed project: %v", err)
		}
	}
	cards := []string{
		`INSERT INTO stand_items (project_id, item_id, session_id, grp, title, detail, who, link, options, command, confirm, created_at, updated_at, revision, category, due_date)
		 VALUES ('shop', 'open', 's1', 'you', 'Open', 'Uitleg', 'Jan', 'https://example.test/x', '[{"label":"Ja"}]', 'npm test', 1, '2027-01-01T00:00:00Z', '2027-01-02T00:00:00Z', 'r1', 'decide', '2027-02-01')`,
		`INSERT INTO stand_items (project_id, item_id, session_id, grp, title, answer, answered_at, created_at, updated_at, revision, unconfirmed, claim_token, source_session_id, source_turn_id, kept_at)
		 VALUES ('shop', 'answered', 's1', 'you', 'Beantwoord', 'Ja', '2027-01-03T00:00:00Z', '2027-01-01T00:00:00Z', '2027-01-03T00:00:00Z', 'r7', 1, 'claim-1', 's9', 't4', '2027-01-04T00:00:00Z')`,
		`INSERT INTO stand_items (project_id, item_id, session_id, grp, title, created_at, updated_at, revision, kept_at)
		 VALUES ('books', 'kept', 's2', 'others', 'Bewaard', '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z', 'r2', '2027-01-05T00:00:00Z')`,
	}
	for _, stmt := range cards {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("seed card: %v", err)
		}
	}
	dump := func() []string {
		rows, err := db.Query(`SELECT * FROM stand_items ORDER BY project_id, item_id`)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = rows.Close() }()
		columns, _ := rows.Columns()
		var out []string
		for rows.Next() {
			values := make([]any, len(columns))
			pointers := make([]any, len(columns))
			for i := range values {
				pointers[i] = &values[i]
			}
			if err := rows.Scan(pointers...); err != nil {
				t.Fatal(err)
			}
			out = append(out, fmt.Sprint(columns, values))
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return out
	}
	want := dump()
	if len(want) != 3 {
		t.Fatalf("seeded %d cards", len(want))
	}
	upTo(t, db, version)
	got := dump()
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("the rebuild changed a card:\nbefore %v\nafter  %v", want, got)
	}
	// A project removed afterwards still takes its own cards and only those.
	if _, err := db.Exec(`DELETE FROM projects WHERE id = 'shop'`); err != nil {
		t.Fatal(err)
	}
	var left int
	if err := db.QueryRow(`SELECT COUNT(*) FROM stand_items`).Scan(&left); err != nil || left != 1 {
		t.Fatalf("after deleting one project %d cards are left, want the other project's 1 (%v)", left, err)
	}
}
