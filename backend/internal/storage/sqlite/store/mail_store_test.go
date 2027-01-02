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

	sentAt := now.Add(-time.Hour).Truncate(time.Millisecond)
	if err := s.AddMailSent(ctx, "a1", []domain.MailSent{{ThreadID: "t1", At: sentAt}, {ThreadID: "t2", At: sentAt}}, now); err != nil {
		t.Fatal(err)
	}
	if at, ok, _ := s.MailThreadSent(ctx, "a1", "t1"); !ok || !at.Equal(sentAt) {
		t.Fatalf("t1 has the owner's mail at %v, got %v %v", sentAt, at, ok)
	}
	if _, ok, _ := s.MailThreadSent(ctx, "a1", "other"); ok {
		t.Fatal("an unknown thread has no mail of the owner")
	}
	// A later mail of the owner moves the moment on; an earlier one never moves it back.
	_ = s.AddMailSent(ctx, "a1", []domain.MailSent{{ThreadID: "t1", At: sentAt.Add(time.Minute)}}, now)
	_ = s.AddMailSent(ctx, "a1", []domain.MailSent{{ThreadID: "t1", At: sentAt.Add(-time.Minute)}}, now)
	if at, _, _ := s.MailThreadSent(ctx, "a1", "t1"); !at.Equal(sentAt.Add(time.Minute)) {
		t.Fatalf("latest mail wins, got %v", at)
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
	// Old threads go, recent ones stay.
	_ = s.AddMailSent(ctx, "a1", []domain.MailSent{{ThreadID: "old", At: now.AddDate(0, 0, -200)}}, now)
	if err := s.PruneMail(ctx, now.Add(time.Hour), now.AddDate(0, 0, -90)); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := s.MailThreadSent(ctx, "a1", "old"); ok {
		t.Fatal("a thread with no mail of the owner for 200 days is forgotten")
	}
	if _, ok, _ := s.MailThreadSent(ctx, "a1", "t2"); !ok {
		t.Fatal("a recent thread stays")
	}
	if kept, _ := s.ListMailKept(ctx, time.Time{}); len(kept) != 0 {
		t.Fatalf("pruned, kept = %+v", kept)
	}

	// Removing one account takes its threads with it.
	if err := s.DeleteMailAccount(ctx, "a1"); err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := s.MailThreadSent(ctx, "a1", "t1"); ok {
		t.Fatal("threads go with the account")
	}

	// Wipe empties everything, including the client.
	_ = s.SaveMailAccount(ctx, a)
	_ = s.AddMailSent(ctx, "a1", []domain.MailSent{{ThreadID: "t9", At: now}}, now)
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

func TestMailStoreKeepsTheAnswersForTheCardAndDropsThemPerThread(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
	if err := s.SaveMailAccount(ctx, domain.MailAccount{ID: "a1", Email: "one@example.org", RefreshSealed: []byte("r"), CreatedAt: now}); err != nil {
		t.Fatal(err)
	}
	add := func(id, thread, who string, at time.Time) {
		t.Helper()
		if err := s.AddMailAnswer(ctx, domain.MailAnswer{AccountID: "a1", MessageID: id, ThreadID: thread, Who: who, At: at}); err != nil {
			t.Fatal(err)
		}
	}
	add("m1", "t1", "Anna", now)
	add("m1", "t1", "Anna", now) // the same answer twice is one
	add("m2", "t2", "", now.Add(time.Minute))
	list, err := s.ListMailAnswers(ctx)
	if err != nil || len(list) != 2 || list[0].Who != "Anna" || !list[0].At.Equal(now) || list[1].ThreadID != "t2" {
		t.Fatalf("answers = %+v, %v", list, err)
	}
	// The owner wrote in t1 before a later answer: only the earlier answers go.
	add("m3", "t1", "Anna", now.Add(time.Hour))
	n, _ := s.DeleteMailAnswers(ctx, "a1", "t1", now.Add(time.Minute))
	if n != 1 {
		t.Fatalf("one answer came before the owner's mail, %d went", n)
	}
	if list, _ := s.ListMailAnswers(ctx); len(list) != 2 {
		t.Fatalf("the later answer and the other thread stay: %+v", list)
	}
	if err := s.ClearMailAnswers(ctx); err != nil {
		t.Fatal(err)
	}
	if list, _ := s.ListMailAnswers(ctx); len(list) != 0 {
		t.Fatalf("cleared: %+v", list)
	}
	add("m4", "t9", "Bram", now)
	if err := s.DeleteMailAccount(ctx, "a1"); err != nil {
		t.Fatal(err)
	}
	if list, _ := s.ListMailAnswers(ctx); len(list) != 0 {
		t.Fatalf("answers go with the mailbox: %+v", list)
	}
}
