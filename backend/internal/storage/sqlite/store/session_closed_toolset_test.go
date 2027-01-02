package store_test

import (
	"context"
	"testing"
)

// The closed-toolset mark is written with the session and nothing can change it
// afterwards: a later update must not clear it, and must not set it.
func TestClosedToolsetMarkIsWrittenWithTheSessionAndNeverChanges(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mark")

	marked := sampleRecord("mark")
	marked.ClosedToolset = true
	created, err := s.CreateSession(ctx, marked)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	plain, err := s.CreateSession(ctx, sampleRecord("mark"))
	if err != nil {
		t.Fatalf("create plain: %v", err)
	}
	if got, ok, _ := s.GetSession(ctx, created.ID); !ok || !got.ClosedToolset {
		t.Fatal("the mark was not stored")
	}
	if got, _, _ := s.GetSession(ctx, plain.ID); got.ClosedToolset {
		t.Fatal("a plain session must not carry the mark")
	}

	created.ClosedToolset = false
	created.DisplayName = "changed"
	if err := s.UpdateSession(ctx, created); err != nil {
		t.Fatalf("update: %v", err)
	}
	plain.ClosedToolset = true
	plain.DisplayName = "changed"
	if err := s.UpdateSession(ctx, plain); err != nil {
		t.Fatalf("update plain: %v", err)
	}
	if got, _, _ := s.GetSession(ctx, created.ID); !got.ClosedToolset {
		t.Fatal("an update cleared the mark")
	}
	if got, _, _ := s.GetSession(ctx, plain.ID); got.ClosedToolset {
		t.Fatal("an update set the mark on a plain session")
	}
	live, _ := s.ListAllSessions(ctx)
	marks := 0
	for _, r := range live {
		if r.ClosedToolset {
			marks++
		}
	}
	if marks != 1 {
		t.Fatalf("list returned %d marked sessions, want 1", marks)
	}
}
