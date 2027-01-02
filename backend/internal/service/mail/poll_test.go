package mail

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const (
	bankFrom   = "Fictional Bank <service@bank.example>"
	friendFrom = "Anna de Vries <anna@example.org>"
)

// startedThread puts a mail the owner sent in the mailbox, so its thread is the owner's.
func (r *rig) startedThread(id string) {
	r.g.add(fakeMessage{ID: id, Labels: []string{"SENT"}, From: "owner@example.org", Subject: "vraag"})
}

func TestFirstSignInAnnouncesNothingOldAndLearnsTheThreadsTheOwnerStarted(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom})
	r.g.add(fakeMessage{ID: "u1", Labels: []string{"INBOX", "CATEGORY_UPDATES"}, From: bankFrom, Subject: "factuur"})
	a := r.signedIn(t)
	r.poll()
	if len(r.n.list) != 0 {
		t.Fatalf("old mail must not give notices: %v", r.n.list)
	}
	if kept, _ := r.store.ListMailKept(context.Background(), time.Time{}); len(kept) != 0 {
		t.Fatalf("old mail must not be kept: %v", kept)
	}
	if _, followed, _ := r.store.MailThreadSent(context.Background(), a.ID, "t1"); !followed {
		t.Fatal("the thread the owner wrote in must be known")
	}
	if got, _, _ := r.store.GetMailAccount(context.Background(), a.ID); got.HistoryID == "" || got.Status != domain.MailAccountOK {
		t.Fatalf("account after sign-in = %+v", got)
	}
}

func TestAReplyInAThreadTheOwnerStartedGivesOneCalmNotice(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom, Subject: "Re: vraag"})
	r.poll()
	if len(r.n.list) != 1 || r.n.list[0] != "Antwoord van Anna de Vries op een mail van jou" {
		t.Fatalf("notices = %v", r.n.list)
	}
	// Polling again does not repeat it.
	r.poll()
	if len(r.n.list) != 1 {
		t.Fatalf("repeated: %v", r.n.list)
	}
	// A second reply is a second notice with its own key.
	r.g.add(fakeMessage{ID: "r2", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom, Subject: "Re: Re: vraag"})
	r.poll()
	if len(r.n.list) != 2 || r.n.keys[0] == r.n.keys[1] {
		t.Fatalf("notices = %v keys = %v", r.n.list, r.n.keys)
	}
}

func TestTheNoticeNeverHoldsTheSubjectOrTheText(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: bankFrom, Subject: "Uw code is 482913"})
	r.poll()
	if len(r.n.list) != 1 {
		t.Fatalf("a reply from a bank in a thread the owner started still counts: %v", r.n.list)
	}
	if strings.Contains(r.n.list[0], "482913") || strings.Contains(strings.ToLower(r.n.list[0]), "code") || strings.Contains(r.n.list[0], "@") {
		t.Fatalf("the notice must hold the sender and nothing else: %q", r.n.list[0])
	}
}

func TestTheSenderNameIsAnOnOffChoice(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	r.signedIn(t)
	if st, _ := r.svc.State(context.Background()); !st.NotifySender {
		t.Fatal("the sender name is on by default")
	}
	if err := r.svc.SetNotifySender(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	if len(r.n.list) != 1 || strings.Contains(r.n.list[0], "Anna") {
		t.Fatalf("with the name off the notice has no name: %v", r.n.list)
	}
}

func TestAReplyAlwaysCountsWhateverItsCategory(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	r.signedIn(t)
	for i, cat := range []string{"CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS", "CATEGORY_UPDATES", "CATEGORY_PERSONAL"} {
		r.g.add(fakeMessage{ID: "r" + string(rune('a'+i)), ThreadID: "t1", Labels: []string{"INBOX", cat}, From: friendFrom})
	}
	r.poll()
	if len(r.n.list) != 5 {
		t.Fatalf("every reply in the owner's thread counts, got %d", len(r.n.list))
	}
}

func TestMailOutsideThreadsTheOwnerStartedIsFilteredByCategory(t *testing.T) {
	r := newRig(t)
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "p1", Labels: []string{"INBOX", "CATEGORY_PROMOTIONS"}, From: "Shop <deals@shop.example>", Subject: "50% korting"})
	r.g.add(fakeMessage{ID: "s1", Labels: []string{"INBOX", "CATEGORY_SOCIAL"}, From: "Network <no-reply@social.example>", Subject: "iemand volgt je"})
	r.g.add(fakeMessage{ID: "f1", Labels: []string{"INBOX", "CATEGORY_FORUMS"}, From: "List <list@forum.example>", Subject: "digest"})
	r.g.add(fakeMessage{ID: "u1", Labels: []string{"INBOX", "CATEGORY_UPDATES"}, From: "Webshop <orders@shop.example>", Subject: "Uw bestelling is onderweg"})
	r.g.add(fakeMessage{ID: "u2", Labels: []string{"INBOX", "CATEGORY_UPDATES"}, From: bankFrom, Subject: "Factuur 2027-001"})
	r.g.add(fakeMessage{ID: "x1", Labels: []string{"INBOX", "CATEGORY_PERSONAL"}, From: friendFrom, Subject: "koffie?"})
	r.g.add(fakeMessage{ID: "sp", Labels: []string{"SPAM"}, From: "x@example.org"})
	r.poll()
	if len(r.n.list) != 0 {
		t.Fatalf("mail outside the owner's threads gives no notice: %v", r.n.list)
	}
	kept, _ := r.store.ListMailKept(context.Background(), time.Time{})
	if len(kept) != 2 {
		t.Fatalf("Updates (invoices, orders, deliveries) are kept, nothing else: %+v", kept)
	}
	for _, k := range kept {
		if k.Sender == "" || k.Subject == "" {
			t.Fatalf("kept as sender and subject: %+v", k)
		}
	}
}

func TestTheOwnersOwnReplyFromAnotherDeviceGivesNoNotice(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "mine1", ThreadID: "t1", Labels: []string{"SENT"}, From: "Me <owner@example.org>"})
	// Even without the SENT label (a copy delivered to the inbox), the address is the owner's.
	r.g.add(fakeMessage{ID: "mine2", ThreadID: "t1", Labels: []string{"INBOX"}, From: "Me <Owner@Example.org>"})
	r.poll()
	if len(r.n.list) != 0 {
		t.Fatalf("own mail is not news: %v", r.n.list)
	}
}

func TestAThreadStartedAndAnsweredInOneBatchIsRecognised(t *testing.T) {
	r := newRig(t)
	r.signedIn(t)
	r.startedThread("t9")
	r.g.add(fakeMessage{ID: "r9", ThreadID: "t9", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	if len(r.n.list) != 1 {
		t.Fatalf("notices = %v", r.n.list)
	}
}

func TestAThreadSomeoneElseStartedIsFollowedOnceTheOwnerHasAnswered(t *testing.T) {
	r := newRig(t)
	r.signedIn(t)
	// The customer writes: nothing yet, the owner has not written.
	r.g.add(fakeMessage{ID: "o1", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	if len(r.n.list) != 0 {
		t.Fatalf("a mail in a thread the owner never wrote in is no answer: %v", r.n.list)
	}
	// The owner answers, and then the customer answers back.
	r.g.add(fakeMessage{ID: "o2", ThreadID: "o1", Labels: []string{"SENT"}, From: "owner@example.org"})
	r.poll()
	r.g.add(fakeMessage{ID: "o3", ThreadID: "o1", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	if len(r.n.list) != 1 {
		t.Fatalf("the customer answered the owner's mail: want one notice, got %v", r.n.list)
	}
}

func TestOnlyMailAfterTheOwnersOwnMailInTheThreadIsAnAnswer(t *testing.T) {
	r := newRig(t)
	r.signedIn(t)
	// All three arrive in one batch, in this order: the customer's first mail came
	// before the owner wrote, so it is not an answer; the last one is.
	r.g.add(fakeMessage{ID: "o1", Labels: []string{"INBOX"}, From: friendFrom})
	r.g.add(fakeMessage{ID: "o2", ThreadID: "o1", Labels: []string{"SENT"}, From: "owner@example.org"})
	r.g.add(fakeMessage{ID: "o3", ThreadID: "o1", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	if len(r.n.list) != 1 || r.n.keys[0] != "mail:"+accountID("owner@example.org")+":o3" {
		t.Fatalf("only the mail after the owner's is an answer: keys %v", r.n.keys)
	}
}

func TestAnOwnerThreadFromBeforeSignInIsFollowedWhoeverBeganIt(t *testing.T) {
	r := newRig(t)
	r.g.add(fakeMessage{ID: "c1", Labels: []string{"INBOX"}, From: friendFrom})
	r.g.add(fakeMessage{ID: "c2", ThreadID: "c1", Labels: []string{"SENT"}, From: "owner@example.org"})
	a := r.signedIn(t)
	if _, followed, _ := r.store.MailThreadSent(context.Background(), a.ID, "c1"); !followed {
		t.Fatal("the look-back must follow a thread the owner answered, whoever began it")
	}
	r.g.add(fakeMessage{ID: "c3", ThreadID: "c1", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	if len(r.n.list) != 1 {
		t.Fatalf("want one notice, got %v", r.n.list)
	}
}

func TestOutOfOfficeAndBulkMailInAFollowedThreadStaySilent(t *testing.T) {
	cases := map[string]map[string]string{
		"out of office": {"Auto-Submitted": "auto-replied"},
		"bulk":          {"Precedence": "bulk"},
		"list":          {"Precedence": "list"},
		"junk":          {"Precedence": "junk"},
	}
	for name, h := range cases {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			r.startedThread("t1")
			r.signedIn(t)
			r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom, Headers: h})
			r.poll()
			if len(r.n.list) != 0 {
				t.Fatalf("automatic and bulk mail gives no notice: %v", r.n.list)
			}
			// A real person in the same thread still does.
			r.g.add(fakeMessage{ID: "r2", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom})
			r.poll()
			if len(r.n.list) != 1 {
				t.Fatalf("a person's answer still counts: %v", r.n.list)
			}
		})
	}
}

func TestAnExpiredHistoryIdGetsABoundedResyncWithoutAFlood(t *testing.T) {
	r := newRig(t)
	for i := 0; i < 6; i++ {
		r.startedThread("t" + string(rune('a'+i)))
	}
	r.signedIn(t)
	// While the daemon was away, six owner threads got answers and the history id aged out.
	for i := 0; i < 6; i++ {
		r.g.add(fakeMessage{ID: "r" + string(rune('a'+i)), ThreadID: "t" + string(rune('a'+i)), Labels: []string{"INBOX"}, From: friendFrom})
	}
	r.g.historyOld = true
	r.poll()
	if len(r.n.list) != maxResyncNotices {
		t.Fatalf("a resync is bounded to %d notices, got %d", maxResyncNotices, len(r.n.list))
	}
	got, _, _ := r.store.GetMailAccount(context.Background(), accountID("owner@example.org"))
	if got.HistoryID == "" || got.Status != domain.MailAccountOK {
		t.Fatalf("resync must leave a current history id: %+v", got)
	}
	// The next poll, with a working history list, announces nothing old.
	r.g.historyOld = false
	before := len(r.n.list)
	r.poll()
	if len(r.n.list) != before {
		t.Fatalf("no old notices afterwards: %v", r.n.list)
	}
}

func TestAResyncDoesNotRepeatWhatWasAnnounced(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	if len(r.n.list) != 1 {
		t.Fatal("first notice")
	}
	r.g.historyOld = true
	r.poll()
	if len(r.n.list) != 1 {
		t.Fatalf("a resync must not announce the same mail again: %v", r.n.list)
	}
}

func TestADeadSignInGivesOneCardNotSilence(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	a := r.signedIn(t)
	r.svc.tokens = map[string]cachedToken{} // force a refresh
	r.g.refreshError = "invalid_grant"
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	got, _, _ := r.store.GetMailAccount(context.Background(), a.ID)
	if got.Status != domain.MailAccountNeedsSignIn {
		t.Fatalf("status = %q", got.Status)
	}
	card := r.c.put[signInCardID(a.ID)]
	if card == "" || !strings.Contains(card, "7 dagen") || !strings.Contains(card, "In prod") {
		t.Fatalf("the card must explain the 7-day limit of a project in Testing: %q", card)
	}
	// It is one card, not one per poll.
	r.poll()
	r.poll()
	if r.c.puts != 1 {
		t.Fatalf("%d cards", r.c.puts)
	}
	// Signing in again removes the card and reads again.
	r.g.refreshError = ""
	r2 := r.signedIn(t)
	if r2.ID != a.ID {
		t.Fatal("the same mailbox keeps its id")
	}
	if len(r.c.removed) == 0 || r.c.put[signInCardID(a.ID)] != "" {
		t.Fatal("the card must go when the owner signs in again")
	}
	r.poll()
	if len(r.n.list) != 1 {
		t.Fatalf("after signing in again the reply is announced: %v", r.n.list)
	}
}

func TestAProjectClientThatGoogleNoLongerKnowsSaysSo(t *testing.T) {
	r := newRig(t)
	a := r.signedIn(t)
	r.svc.tokens = map[string]cachedToken{}
	r.g.clientSecret = "GOCSPX-someotherSecretValue12345"
	r.poll()
	card := r.c.put[signInCardID(a.ID)]
	if !strings.Contains(card, "eigen project") {
		t.Fatalf("card = %q", card)
	}
}

func TestATemporaryFailureBacksOffWithoutACard(t *testing.T) {
	r := newRig(t)
	r.signedIn(t)
	r.svc.tokens = map[string]cachedToken{}
	r.g.tokenDown = true
	r.poll()
	if r.c.puts != 0 {
		t.Fatal("a passing failure is not a dead sign-in")
	}
	n := len(r.g.requests)
	r.poll() // still inside the backoff
	if len(r.g.requests) != n {
		t.Fatal("no new request while backing off")
	}
	r.now = r.now.Add(time.Hour)
	r.g.tokenDown = false
	r.poll()
	a, _, _ := r.store.GetMailAccount(context.Background(), accountID("owner@example.org"))
	if a.Status != domain.MailAccountOK {
		t.Fatal("it recovers")
	}
}

func TestNoticesHaveADailySafetyCap(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	r.signedIn(t)
	for i := 0; i < maxNoticesPerDay+5; i++ {
		r.g.add(fakeMessage{ID: "r" + string(rune('A'+i)), ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom})
	}
	r.poll()
	if len(r.n.list) != maxNoticesPerDay {
		t.Fatalf("%d notices, want the cap %d", len(r.n.list), maxNoticesPerDay)
	}
}

func TestTwoMailboxesAreReadSeparatelyAndOneCanBeRemoved(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	a := r.signedIn(t)
	// A second mailbox: same fake Google, another address.
	r.g.email = "second@example.org"
	b := r.signedIn(t)
	if a.ID == b.ID {
		t.Fatal("two addresses are two mailboxes")
	}
	st, _ := r.svc.State(context.Background())
	if len(st.Accounts) != 2 {
		t.Fatalf("accounts = %+v", st.Accounts)
	}
	if err := r.svc.RemoveAccount(context.Background(), a.ID); err != nil {
		t.Fatal(err)
	}
	st, _ = r.svc.State(context.Background())
	if len(st.Accounts) != 1 || st.Accounts[0].ID != b.ID {
		t.Fatalf("the other mailbox stays: %+v", st.Accounts)
	}
	r.g.mu.Lock()
	revoked := len(r.g.revoked)
	r.g.mu.Unlock()
	if revoked != 1 {
		t.Fatalf("the removed sign-in must be revoked at Google, revoked = %d", revoked)
	}
}

func TestMailOffAndWipeRemovesEverything(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "u1", Labels: []string{"INBOX", "CATEGORY_UPDATES"}, From: bankFrom, Subject: "factuur"})
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	if err := r.svc.Wipe(context.Background()); err != nil {
		t.Fatal(err)
	}
	st, _ := r.svc.State(context.Background())
	if len(st.Accounts) != 0 || st.ClientConfigured || st.KeptCount != 0 {
		t.Fatalf("state after wipe = %+v", st)
	}
	r.store.mu.Lock()
	left := len(r.store.threads) + len(r.store.seen) + len(r.store.kept) + len(r.store.accounts)
	r.store.mu.Unlock()
	if left != 0 {
		t.Fatalf("%d records left", left)
	}
	r.g.mu.Lock()
	defer r.g.mu.Unlock()
	if len(r.g.revoked) != 1 {
		t.Fatalf("sign-in must be revoked: %v", r.g.revoked)
	}
}

func TestNothingIsStoredAsPlainText(t *testing.T) {
	r := newRig(t)
	a := r.signedIn(t)
	if strings.Contains(string(a.RefreshSealed), "refresh-secret-1") {
		t.Fatal("the sign-in must be stored sealed")
	}
	s, _ := r.store.GetMailSettings(context.Background())
	if strings.Contains(string(s.ClientSecretSealed), r.g.clientSecret) {
		t.Fatal("the client secret must be stored sealed")
	}
	st, _ := r.svc.State(context.Background())
	if strings.Contains(st.ClientHint, r.g.clientSecret) || len(st.ClientHint) > 12 {
		t.Fatalf("the state must not leak the client: %q", st.ClientHint)
	}
}

func TestWithoutSecureStorageNothingIsKept(t *testing.T) {
	r := newRig(t)
	r.svc.vault = noVaultForTest{}
	err := r.svc.SaveClient(context.Background(), r.g.clientID, r.g.clientSecret)
	if err == nil {
		t.Fatal("a secret must not be kept without a safe place")
	}
	if s, _ := r.store.GetMailSettings(context.Background()); s.ClientID != "" {
		t.Fatal("nothing may be stored")
	}
}

type noVaultForTest struct{}

func (noVaultForTest) Seal([]byte) ([]byte, error) { return nil, ErrNoSecureStorage }
func (noVaultForTest) Open([]byte) ([]byte, error) { return nil, ErrNoSecureStorage }

func TestSaveClientTellsAWrongPairAtOnce(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	err := r.svc.SaveClient(ctx, r.g.clientID, "GOCSPX-thisIsNotTheRightSecret1234")
	if err == nil || !strings.Contains(err.Error(), "Google kent deze combinatie") {
		t.Fatalf("err = %v", err)
	}
	r.g.tokenDown = true
	err = r.svc.SaveClient(ctx, r.g.clientID, r.g.clientSecret)
	if err == nil || !strings.Contains(err.Error(), "Google nu niet bereiken") {
		t.Fatalf("err = %v", err)
	}
	r.g.tokenDown = false
	if err := r.svc.SaveClient(ctx, r.g.clientID, r.g.clientSecret); err != nil {
		t.Fatalf("right pair: %v", err)
	}
}

func TestASignInWithAWrongStateIsRefused(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	if err := r.svc.SaveClient(ctx, r.g.clientID, r.g.clientSecret); err != nil {
		t.Fatal(err)
	}
	start, err := r.svc.BeginSignIn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	redirect := redirectOf(t, start.URL)
	resp := httpGet(t, redirect+"?state=forged&code=good-code")
	if resp != 400 {
		t.Fatalf("status = %d", resp)
	}
	if st, _ := r.svc.SignInStatus(start.ID); st.State != "waiting" {
		t.Fatalf("a forged answer must not end the sign-in: %+v", st)
	}
	if accounts, _ := r.store.ListMailAccounts(ctx); len(accounts) != 0 {
		t.Fatal("nothing may be connected")
	}
}

func TestAnAnswerOfAccessDeniedConnectsNothing(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	_ = r.svc.SaveClient(ctx, r.g.clientID, r.g.clientSecret)
	start, _ := r.svc.BeginSignIn(ctx)
	u := parseURL(t, start.URL)
	httpGet(t, redirectOf(t, start.URL)+"?state="+u.Query().Get("state")+"&error=access_denied")
	st, _ := r.svc.SignInStatus(start.ID)
	if st.State != "failed" || !strings.Contains(st.Message, "geen toestemming") {
		t.Fatalf("state = %+v", st)
	}
}

func TestSignInNeedsTheClientFirst(t *testing.T) {
	r := newRig(t)
	if _, err := r.svc.BeginSignIn(context.Background()); err == nil {
		t.Fatal("sign-in without a client must be refused")
	}
}

func TestWithoutALinkedMailboxNothingRunsAndNothingIsAsked(t *testing.T) {
	r := newRig(t)
	r.poll()
	r.poll()
	if len(r.g.requests) != 0 || len(r.n.list) != 0 || r.c.puts != 0 {
		t.Fatalf("no mailbox, yet: requests=%d notices=%v cards=%d", len(r.g.requests), r.n.list, r.c.puts)
	}
	// Saving the client alone (no sign-in yet) does not start reading either.
	if err := r.svc.SaveClient(context.Background(), r.g.clientID, r.g.clientSecret); err != nil {
		t.Fatal(err)
	}
	before := len(r.g.requests)
	r.poll()
	if len(r.g.requests) != before || r.c.puts != 0 {
		t.Fatal("a client without a mailbox reads nothing")
	}
}

func TestTheNoticeWithoutTheSenderNameStillSaysWhatHappened(t *testing.T) {
	if got := NoticeText("Anna", true); got != "Antwoord van Anna op een mail van jou" {
		t.Fatal(got)
	}
	if got := NoticeText("Anna", false); got != "Antwoord op een mail van jou" {
		t.Fatal(got)
	}
	if got := NoticeText("", true); got != "Antwoord op een mail van jou" {
		t.Fatal(got)
	}
}

func TestMoreChangesThanOneReadTakesGetAResyncNotASilentSkip(t *testing.T) {
	r := newRig(t)
	for i := 0; i < 6; i++ {
		r.startedThread("t" + string(rune('a'+i)))
	}
	r.signedIn(t)
	r.g.historyPage = 1 // one change per answer: six changes need more pages than one read takes
	for i := 0; i < 6; i++ {
		r.g.add(fakeMessage{ID: "r" + string(rune('a'+i)), ThreadID: "t" + string(rune('a'+i)), Labels: []string{"INBOX"}, From: friendFrom})
	}
	r.poll()
	if len(r.n.list) != maxResyncNotices {
		t.Fatalf("too many changes must give the bounded resync (%d notices), got %d", maxResyncNotices, len(r.n.list))
	}
	got, _, _ := r.store.GetMailAccount(context.Background(), accountID("owner@example.org"))
	if got.Status != domain.MailAccountOK || got.HistoryID != strconv.Itoa(r.g.historyID) {
		t.Fatalf("after the resync the position is current and the sign-in fine: %+v", got)
	}
}

func TestABusyDatabaseDoesNotKillTheSignIn(t *testing.T) {
	r := newRig(t)
	a := r.signedIn(t)
	r.svc.tokens = map[string]cachedToken{} // force a refresh, which needs the client
	r.store.settingsErr = errors.New("database is locked")
	r.poll()
	got, _, _ := r.store.GetMailAccount(context.Background(), a.ID)
	if got.Status != domain.MailAccountOK {
		t.Fatalf("a passing database error must not mark the sign-in dead: %q", got.Status)
	}
	if len(r.c.put) != 0 {
		t.Fatalf("and it must not put a card: %v", r.c.put)
	}
	r.store.settingsErr = nil
	r.poll()
	got, _, _ = r.store.GetMailAccount(context.Background(), a.ID)
	if got.Status != domain.MailAccountOK {
		t.Fatalf("it works again afterwards: %q", got.Status)
	}
}

func TestAReplyOnAPastTheLastAllowedPageIsStillAnnounced(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	r.signedIn(t)
	r.g.historyPage = 1
	// Six pages of changes; only the last one, past the fifth page, is the reply.
	for i := 0; i < 5; i++ {
		r.g.add(fakeMessage{ID: "n" + string(rune('a'+i)), Labels: []string{"INBOX", "CATEGORY_PROMOTIONS"}, From: bankFrom})
	}
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	if len(r.n.list) != 1 {
		t.Fatalf("the reply on page six must be announced once: %v", r.n.list)
	}
	r.poll()
	if len(r.n.list) != 1 {
		t.Fatalf("and not again: %v", r.n.list)
	}
}

func logOf(r *rig) *bytes.Buffer {
	var buf bytes.Buffer
	r.svc.log = slog.New(slog.NewTextHandler(&buf, nil))
	return &buf
}

func TestWithAWorkingPhoneOnlyThePushHappensAndNoCardIsPut(t *testing.T) {
	r := newRig(t)
	log := logOf(r)
	r.startedThread("t1")
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom, Subject: "geheim onderwerp"})
	r.poll()
	if len(r.n.list) != 1 || len(r.c.put) != 0 {
		t.Fatalf("a working phone: one push, no card: %v %v", r.n.list, r.c.put)
	}
	out := log.String()
	if !strings.Contains(out, "via=phone") || strings.Contains(out, "Anna") || strings.Contains(out, "geheim") {
		t.Fatalf("the log says it went by phone and holds no name or subject: %q", out)
	}
}

func TestWithoutAPhoneTheAnswersGoOnOneCardThatIsUpdated(t *testing.T) {
	r := newRig(t)
	log := logOf(r)
	r.n.noPhone = true
	for _, id := range []string{"t1", "t2", "t3"} {
		r.startedThread(id)
	}
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: "Anna de Vries <anna@example.org>", Subject: "geheim onderwerp"})
	r.poll()
	card := r.c.put[answersCardID]
	if !strings.Contains(card, "Antwoord van Anna de Vries op een mail van jou") {
		t.Fatalf("one answer: the card says it like the notice: %q", card)
	}
	r.g.add(fakeMessage{ID: "r2", ThreadID: "t2", Labels: []string{"INBOX"}, From: "Bram <bram@example.org>"})
	r.g.add(fakeMessage{ID: "r3", ThreadID: "t3", Labels: []string{"INBOX"}, From: "Carla <carla@example.org>"})
	r.poll()
	card = r.c.put[answersCardID]
	if !strings.HasPrefix(card, "3 antwoorden op je mail\n") || !strings.HasSuffix(card, "Open je mail om te antwoorden.") || !strings.Contains(card, "Anna de Vries") || !strings.Contains(card, "Bram") || !strings.Contains(card, "Carla") {
		t.Fatalf("three answers: the same card is updated with the names: %q", card)
	}
	if len(r.c.put) != 1 {
		t.Fatalf("one card, not one per answer: %v", r.c.put)
	}
	out := log.String()
	if !strings.Contains(out, "via=card") || strings.Contains(out, "Anna") || strings.Contains(out, "geheim") {
		t.Fatalf("the log says it went by card and holds no name or subject: %q", out)
	}
	if strings.Contains(card, "geheim") {
		t.Fatalf("no subject on the card: %q", card)
	}
}

func TestTheAnswerCardShowsAtMostFiveLinesAndStartsAgainWhenClosed(t *testing.T) {
	var list []domain.MailAnswer
	for _, w := range []string{"A", "B", "C", "D", "E", "F", "G"} {
		list = append(list, domain.MailAnswer{AccountID: "x", Who: w})
	}
	title, detail := answersCard(list, nil, false)
	lines := strings.Split(detail, "\n")
	if title != "7 antwoorden op je mail" || len(lines) != maxAnswerLines+1 || !strings.Contains(detail, "en nog 3 anderen") || lines[maxAnswerLines] != answersAction {
		t.Fatalf("at most five name lines, then what to do: %q / %q", title, detail)
	}
	r := newRig(t)
	r.n.noPhone = true
	r.startedThread("t1")
	r.startedThread("t2")
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	delete(r.c.put, answersCardID) // the owner closed the card
	r.g.add(fakeMessage{ID: "r2", ThreadID: "t2", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	if card := r.c.put[answersCardID]; !strings.HasPrefix(card, "Antwoord van") {
		t.Fatalf("a closed card starts again from one answer: %q", card)
	}
}

func TestWithTheSenderNameOffTheCardHasNoNames(t *testing.T) {
	r := newRig(t)
	r.n.noPhone = true
	r.store.settings.NotifySender = false
	r.startedThread("t1")
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom})
	r.poll()
	if card := r.c.put[answersCardID]; strings.Contains(card, "Anna") || !strings.Contains(card, "Antwoord op een mail van jou") {
		t.Fatalf("no name when the switch is off: %q", card)
	}
}

func TestAnExpiredAccessTokenIsRenewedOnceAndTheSignInStaysAlive(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	a := r.signedIn(t)
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom})
	r.g.unauthorizedOnce = true
	r.poll()
	got, _, _ := r.store.GetMailAccount(context.Background(), a.ID)
	if got.Status != domain.MailAccountOK || len(r.c.put) != 0 {
		t.Fatalf("one 401 must not kill the sign-in: %q %v", got.Status, r.c.put)
	}
	if len(r.n.list) != 1 {
		t.Fatalf("and the read went on with a fresh token: %v", r.n.list)
	}
}

func TestAGmailApiThatIsOffGivesOneClearCardAndNoDeadSignIn(t *testing.T) {
	r := newRig(t)
	a := r.signedIn(t)
	r.g.apiOff = true
	r.poll()
	got, _, _ := r.store.GetMailAccount(context.Background(), a.ID)
	card := r.c.put[apiCardID(a.ID)]
	if got.Status != domain.MailAccountOK || !strings.Contains(card, "Gmail API") || !strings.Contains(card, "Enable") {
		t.Fatalf("a clear card, and the sign-in itself is fine: %q %q", got.Status, card)
	}
	if _, wrong := r.c.put[signInCardID(a.ID)]; wrong {
		t.Fatal("it is not a sign-in problem")
	}
	// Once the owner switched it on, it works again and the card goes.
	r.g.apiOff = false
	r.now = r.now.Add(time.Hour)
	r.poll()
	if _, still := r.c.put[apiCardID(a.ID)]; still {
		t.Fatalf("the card goes when reading works again: %v", r.c.put)
	}
}

func TestTheAnswerCardSaysWhatToDoAndWhichMailboxWhenThereAreSeveral(t *testing.T) {
	list := []domain.MailAnswer{{AccountID: "a", Who: "Anna"}, {AccountID: "b", Who: "Bram"}}
	emails := map[string]string{"a": "one@example.org", "b": "two@example.org"}
	_, detail := answersCard(list, emails, true)
	if !strings.Contains(detail, "Anna (one@example.org)") || !strings.Contains(detail, "Bram (two@example.org)") || !strings.HasSuffix(detail, answersAction) {
		t.Fatalf("with two mailboxes each line names its mailbox: %q", detail)
	}
	_, detail = answersCard(list, emails, false)
	if strings.Contains(detail, "example.org") {
		t.Fatalf("with one mailbox there is no mailbox on the lines: %q", detail)
	}
}

func TestANameGoesOffTheCardOnceTheOwnerAnsweredInThatThread(t *testing.T) {
	r := newRig(t)
	r.n.noPhone = true
	r.startedThread("t1")
	r.startedThread("t2")
	a := r.signedIn(t)
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: "Anna <anna@example.org>"})
	r.g.add(fakeMessage{ID: "r2", ThreadID: "t2", Labels: []string{"INBOX"}, From: "Bram <bram@example.org>"})
	r.poll()
	if card := r.c.put[answersCardID]; !strings.HasPrefix(card, "2 antwoorden") {
		t.Fatalf("two answers first: %q", card)
	}
	// The owner answers Anna: her name goes, Bram stays.
	r.g.add(fakeMessage{ID: "s1", ThreadID: "t1", Labels: []string{"SENT"}, From: "owner@example.org"})
	r.poll()
	card := r.c.put[answersCardID]
	if strings.Contains(card, "Anna") || !strings.Contains(card, "Bram") || !strings.HasPrefix(card, "Antwoord van Bram") {
		t.Fatalf("Anna's line goes, Bram's stays: %q", card)
	}
	// The owner answers Bram too: nobody is left, so the card goes.
	r.g.add(fakeMessage{ID: "s2", ThreadID: "t2", Labels: []string{"SENT"}, From: "owner@example.org"})
	r.poll()
	if _, still := r.c.put[answersCardID]; still {
		t.Fatalf("no one left: the card is removed: %v", r.c.put)
	}
	if left, _ := r.store.ListMailAnswers(context.Background()); len(left) != 0 {
		t.Fatalf("nothing kept: %+v (account %s)", left, a.ID)
	}
}

func TestTheCountSurvivesARestartOfAyo(t *testing.T) {
	r := newRig(t)
	r.n.noPhone = true
	r.startedThread("t1")
	r.startedThread("t2")
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: "Anna <anna@example.org>"})
	r.poll()
	// Ayo restarts: a new service on the same stored data, the card still on the Stand.
	again := New(Deps{Store: r.store, Vault: fakeVault{}, Endpoints: r.g.endpoints(), Notifier: r.n, Cards: r.c, Clock: func() time.Time { return r.now }, PollEvery: time.Minute})
	r.svc = again
	r.g.add(fakeMessage{ID: "r2", ThreadID: "t2", Labels: []string{"INBOX"}, From: "Bram <bram@example.org>"})
	r.poll()
	card := r.c.put[answersCardID]
	if !strings.HasPrefix(card, "2 antwoorden op je mail") || !strings.Contains(card, "Anna") || !strings.Contains(card, "Bram") {
		t.Fatalf("after a restart the second answer makes two, not one: %q", card)
	}
}

func TestTheAnswerCardNeverHoldsTheSubject(t *testing.T) {
	r := newRig(t)
	r.n.noPhone = true
	r.startedThread("t1")
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: "Anna <anna@example.org>", Subject: "geheim onderwerp"})
	r.poll()
	if card := r.c.put[answersCardID]; strings.Contains(card, "geheim") {
		t.Fatalf("no subject on the card: %q", card)
	}
}

func TestAListUnsubscribeHeaderDoesNotSilenceARealAnswer(t *testing.T) {
	r := newRig(t)
	r.startedThread("t1")
	r.signedIn(t)
	r.g.add(fakeMessage{ID: "r1", ThreadID: "t1", Labels: []string{"INBOX"}, From: friendFrom, Headers: map[string]string{"List-Unsubscribe": "<https://shop.example/unsub>"}})
	r.poll()
	if len(r.n.list) != 1 {
		t.Fatalf("a supplier's answer with an unsubscribe header is still an answer: %v", r.n.list)
	}
}
