package store_test

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// fileHas says whether the database file or its write-ahead log holds the text.
func fileHas(t *testing.T, dir, text string) bool {
	t.Helper()
	for _, name := range []string{"ao.db", "ao.db-wal"} {
		b, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			t.Fatalf("read %s: %v", name, err)
		}
		if bytes.Contains(b, []byte(text)) {
			return true
		}
	}
	return false
}

const (
	eraseSubject = "zzsubjectmarkerqx"
	eraseSnippet = "zzsnippetmarkerqx"
	eraseSummary = "zzsummarymarkerqx"
	eraseSender  = "zzsendermarkerqx"
)

func seedMailText(t *testing.T, s *sqlite.Store, now time.Time) {
	t.Helper()
	ctx := context.Background()
	if err := s.SaveMailAccount(ctx, domain.MailAccount{ID: "a1", Email: "one@example.org", RefreshSealed: []byte("r"), CreatedAt: now}); err != nil {
		t.Fatal(err)
	}
	if err := s.AddMailKept(ctx, domain.MailKept{AccountID: "a1", MessageID: "k1", Sender: eraseSender + " <x@example.org>", Subject: eraseSubject, ReceivedAt: now}); err != nil {
		t.Fatal(err)
	}
	if err := s.AddMailUnderstood(ctx, domain.MailUnderstood{AccountID: "a1", MessageID: "u1", Sender: eraseSender + " <x@example.org>", Subject: eraseSubject, Snippet: eraseSnippet, ReceivedAt: now}); err != nil {
		t.Fatal(err)
	}
}

func TestClearingTheFirstLinesAfterARunLeavesNoReadableText(t *testing.T) {
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	ctx := context.Background()
	now := time.Date(2027, 1, 5, 10, 0, 0, 0, time.UTC)
	seedMailText(t, s, now)
	if err := s.SaveMailUnderstood(ctx, "a1", "u1", domain.MailCategoryAsk, eraseSummary); err != nil {
		t.Fatal(err)
	}
	if fileHas(t, dir, eraseSnippet) {
		t.Fatal("the first lines are still readable in ao.db or ao.db-wal after the run")
	}
	// What is shown stays.
	if !fileHas(t, dir, eraseSummary) {
		t.Fatal("the summary is kept for the card")
	}
}

func TestSwitchingOffAndWipingLeaveNoReadableMailText(t *testing.T) {
	for name, wipe := range map[string]func(s *sqlite.Store) error{
		"switch off": func(s *sqlite.Store) error { return s.ClearMailUnderstood(context.Background()) },
		"wipe":       func(s *sqlite.Store) error { return s.WipeMail(context.Background()) },
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			s := sqlitetest.MustOpenAt(t, dir)
			ctx := context.Background()
			now := time.Date(2027, 1, 5, 10, 0, 0, 0, time.UTC)
			seedMailText(t, s, now)
			if err := s.SaveMailUnderstood(ctx, "a1", "u1", domain.MailCategoryAsk, eraseSummary); err != nil {
				t.Fatal(err)
			}
			if err := s.AddMailUnderstood(ctx, domain.MailUnderstood{AccountID: "a1", MessageID: "u2", Sender: eraseSender, Subject: eraseSubject, Snippet: eraseSnippet, ReceivedAt: now}); err != nil {
				t.Fatal(err)
			}
			if err := wipe(s); err != nil {
				t.Fatal(err)
			}
			// Switching off only clears the understood table; the kept subject is
			// a separate thing that the wipe removes.
			texts := []string{eraseSnippet, eraseSummary}
			if name == "wipe" {
				texts = append(texts, eraseSubject, eraseSender)
			}
			for _, text := range texts {
				if fileHas(t, dir, text) {
					t.Errorf("%s: %q is still readable in ao.db or ao.db-wal", name, text)
				}
			}
			// And after a clean stop as well.
			if err := s.Close(); err != nil {
				t.Fatal(err)
			}
			for _, text := range texts {
				if fileHas(t, dir, text) {
					t.Errorf("%s: %q is readable after a clean stop", name, text)
				}
			}
		})
	}
}

// The Stand cards of the mail name senders: erasing a card leaves no name in the file,
// also not from the version before the last refresh.
func TestErasingAMailCardLeavesNoSenderNameInTheFile(t *testing.T) {
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	ctx := context.Background()
	now := time.Date(2027, 1, 5, 10, 0, 0, 0, time.UTC)
	const first, second = "zzfirstsendermarkerqx", "zzsecondsendermarkerqx"
	var last domain.StandItem
	for _, name := range []string{first, second} {
		item, err := s.UpsertStandItem(ctx, domain.StandItem{
			ProjectID: domain.AssistantProjectID, ID: "mail-understood", SessionID: "system", Group: domain.StandGroupYou,
			Title: name + " vraagt iets van je", Detail: name + " vraagt iets van je\nOpen je mail om te kijken.", CreatedAt: now, UpdatedAt: now,
		})
		if err != nil {
			t.Fatal(err)
		}
		last = item
	}
	if !fileHas(t, dir, second) {
		t.Fatal("the card is in the file before it is erased")
	}
	ok, err := s.EraseStandItem(ctx, domain.AssistantProjectID, "mail-understood", last.Revision)
	if err != nil || !ok {
		t.Fatalf("erase: %v %v", ok, err)
	}
	for _, name := range []string{first, second} {
		if fileHas(t, dir, name) {
			t.Errorf("%q is still readable in ao.db or ao.db-wal after the card was erased", name)
		}
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{first, second} {
		if fileHas(t, dir, name) {
			t.Errorf("%q is readable after a clean stop", name)
		}
	}
}
