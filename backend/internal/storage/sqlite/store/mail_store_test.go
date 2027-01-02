package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestMailStoreKeepsAccountsThreadsAndNoticesAndWipesThemAll(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)

	if err := s.SaveMailSettings(ctx, domain.MailSettings{ClientID: "id.example", ClientSecretSealed: []byte("sealed"), NotifySender: true}); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetMailSettings(ctx)
	if err != nil || got.ClientID != "id.example" || string(got.ClientSecretSealed) != "sealed" || !got.NotifySender {
		t.Fatalf("settings = %+v, %v", got, err)
	}

	a := domain.MailAccount{ID: "a1", Email: "one@example.org", RefreshSealed: []byte("r1"), HistoryID: "10", CreatedAt: now}
	if err := s.SaveMailAccount(ctx, a); err != nil {
		t.Fatal(err)
	}
	if err := s.SetMailAccountState(ctx, "a1", "20", domain.MailAccountNeedsSignIn, "x", now); err != nil {
		t.Fatal(err)
	}
	// Signing in again keeps the place where reading stopped and clears the status.
	a.RefreshSealed, a.HistoryID = []byte("r2"), "99"
	if err := s.SaveMailAccount(ctx, a); err != nil {
		t.Fatal(err)
	}
	back, ok, err := s.GetMailAccount(ctx, "a1")
	if err != nil || !ok || back.HistoryID != "20" || back.Status != domain.MailAccountOK || string(back.RefreshSealed) != "r2" {
		t.Fatalf("account = %+v ok=%v err=%v", back, ok, err)
	}

	if err := s.AddMailThreads(ctx, "a1", []string{"t1", "t2"}, now); err != nil {
		t.Fatal(err)
	}
	if started, _ := s.MailThreadStarted(ctx, "a1", "t1"); !started {
		t.Fatal("t1 is the owner's")
	}
	if started, _ := s.MailThreadStarted(ctx, "a1", "other"); started {
		t.Fatal("an unknown thread is not the owner's")
	}

	fresh, _ := s.ClaimMailMessage(ctx, "a1", "m1", true, now)
	again, _ := s.ClaimMailMessage(ctx, "a1", "m1", true, now)
	if !fresh || again {
		t.Fatalf("a message is claimed once: %v %v", fresh, again)
	}
	_, _ = s.ClaimMailMessage(ctx, "a1", "m2", false, now)
	if n, _ := s.MailNoticesSince(ctx, now.Add(-time.Hour)); n != 1 {
		t.Fatalf("only the notified message counts, got %d", n)
	}

	if err := s.AddMailKept(ctx, domain.MailKept{AccountID: "a1", MessageID: "m3", Sender: "Shop", Subject: "Bestelling", ReceivedAt: now}); err != nil {
		t.Fatal(err)
	}
	if kept, _ := s.ListMailKept(ctx, now.Add(-time.Hour)); len(kept) != 1 || kept[0].Subject != "Bestelling" {
		t.Fatalf("kept = %+v", kept)
	}
	if err := s.PruneMail(ctx, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if kept, _ := s.ListMailKept(ctx, time.Time{}); len(kept) != 0 {
		t.Fatalf("pruned, kept = %+v", kept)
	}

	// Removing one account takes its threads with it.
	if err := s.DeleteMailAccount(ctx, "a1"); err != nil {
		t.Fatal(err)
	}
	if started, _ := s.MailThreadStarted(ctx, "a1", "t1"); started {
		t.Fatal("threads go with the account")
	}

	// Wipe empties everything, including the client.
	_ = s.SaveMailAccount(ctx, a)
	_ = s.AddMailThreads(ctx, "a1", []string{"t9"}, now)
	_, _ = s.ClaimMailMessage(ctx, "a1", "m9", true, now)
	if err := s.WipeMail(ctx); err != nil {
		t.Fatal(err)
	}
	if accounts, _ := s.ListMailAccounts(ctx); len(accounts) != 0 {
		t.Fatalf("accounts left: %+v", accounts)
	}
	if set, _ := s.GetMailSettings(ctx); set.ClientID != "" || len(set.ClientSecretSealed) != 0 {
		t.Fatalf("settings left: %+v", set)
	}
	if n, _ := s.MailNoticesSince(ctx, time.Time{}); n != 0 {
		t.Fatalf("notices left: %d", n)
	}
}
