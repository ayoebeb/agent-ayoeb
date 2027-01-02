package mail

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// Run reads every connected mailbox now and then, until ctx ends. It is plain
// code: a timer and the mail service's change list, no model. With no mailbox
// connected it does nothing.
func (s *Service) Run(ctx context.Context) {
	timer := time.NewTimer(20 * time.Second)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		s.PollAll(ctx)
		timer.Reset(s.pollEvery)
	}
}

// PollAll reads each mailbox that is signed in and not waiting out a failure.
func (s *Service) PollAll(ctx context.Context) {
	accounts, err := s.store.ListMailAccounts(ctx)
	if err != nil {
		s.log.Warn("mail: list mailboxes", "err", err)
		return
	}
	if len(accounts) == 0 {
		// No mailbox is linked: nothing runs, nothing is asked, no call leaves.
		return
	}
	for _, a := range accounts {
		if a.Status != domain.MailAccountOK {
			continue
		}
		s.mu.Lock()
		f := s.failing[a.ID]
		s.mu.Unlock()
		if s.now().Before(f.until) {
			continue
		}
		s.pollOne(ctx, a)
	}
	if err := s.store.PruneMail(ctx, s.now().AddDate(0, 0, -30), s.now().AddDate(0, 0, -threadKeepDays)); err != nil {
		s.log.Warn("mail: prune", "err", err)
	}
	// Its own goroutine: a slow model never holds up reading the mailboxes.
	s.spawn(func() { s.Understand(ctx, false) })
}

func (s *Service) pollOne(ctx context.Context, a domain.MailAccount) {
	r := s.reader(a)
	var err error
	if a.HistoryID == "" {
		var p Profile
		if p, err = r.Profile(ctx); err == nil {
			err = s.baseline(ctx, a, r, p)
		}
	} else {
		err = s.readChanges(ctx, a, r)
		if errors.Is(err, ErrHistoryExpired) {
			err = s.resync(ctx, a, r)
		}
	}
	switch {
	case err == nil:
		s.mu.Lock()
		f := s.failing[a.ID]
		delete(s.failing, a.ID)
		s.mu.Unlock()
		if f.apiOff && s.cards != nil {
			s.cards.Remove(ctx, apiCardID(a.ID))
		}
	case errors.Is(err, ErrNeedsSignIn), errors.Is(err, ErrBadClient):
		s.markDead(ctx, a, err)
	default:
		s.mu.Lock()
		f := s.failing[a.ID]
		f.count++
		wait := s.pollEvery << min(f.count, 4)
		f.until = s.now().Add(min(wait, 30*time.Minute))
		putCard := errors.Is(err, ErrAPIDisabled) && !f.apiOff
		if putCard {
			f.apiOff = true
		}
		s.failing[a.ID] = f
		s.mu.Unlock()
		if putCard && s.cards != nil {
			// Signing in again would not help; the switch is in the owner's Google project.
			s.cards.Put(ctx, apiCardID(a.ID), "Mail: zet de Gmail API aan",
				"Google zegt dat de Gmail API in je eigen project uit staat, dus ik kan de mail van "+a.Email+" niet lezen. "+
					"Open je project in Google Cloud, kies Gmail API en druk op Enable. Daarna probeer ik het vanzelf opnieuw.")
		}
		s.log.Warn("mail: reading a mailbox failed, will retry", "err", err)
	}
}

// markDead stops reading a mailbox whose sign-in no longer works, and gives the
// owner one card that says so: never silence.
func (s *Service) markDead(ctx context.Context, a domain.MailAccount, cause error) {
	note := "signin"
	title, detail := "Mail: log opnieuw in", "Google accepteert de aanmelding voor "+a.Email+" niet meer, dus ik lees die mail niet meer. "+
		"Staat je Google-project nog op 'Testing'? Dan vervalt de aanmelding na 7 dagen: zet het project op 'In productie'. "+
		"Log daarna opnieuw in bij Instellingen, Mail."
	if errors.Is(cause, ErrBadClient) {
		note = "client"
		detail = "Google kent de gegevens van je eigen project niet meer (client-ID of clientgeheim), dus ik lees de mail van " + a.Email + " niet meer. " +
			"Vul ze opnieuw in bij Instellingen, Mail."
	}
	if err := s.store.SetMailAccountState(ctx, a.ID, a.HistoryID, domain.MailAccountNeedsSignIn, note, s.now()); err != nil {
		s.log.Warn("mail: record a dead sign-in", "err", err)
	}
	s.forget(a.ID)
	if s.cards != nil {
		s.cards.Put(ctx, signInCardID(a.ID), title, detail)
	}
}

// baseline makes a new mailbox current: where the change list stands now, and the
// threads the owner started. Nothing that is already there gives a notice.
func (s *Service) baseline(ctx context.Context, a domain.MailAccount, r *Reader, p Profile) error {
	if err := s.learnSentThreads(ctx, a, r); err != nil {
		return err
	}
	return s.store.SetMailAccountState(ctx, a.ID, p.HistoryID, domain.MailAccountOK, "", s.now())
}

// learnSentThreads finds the threads the owner has written in: every thread with a
// mail of the owner in it is followed, whoever began it, and the moment of the
// owner's latest mail is kept, because only mail that arrives after it is an answer.
func (s *Service) learnSentThreads(ctx context.Context, a domain.MailAccount, r *Reader) error {
	sent, err := r.Find(ctx, sentLookback, []string{labelSent}, maxSentMails)
	if err != nil {
		return err
	}
	done := map[string]bool{}
	var threads []domain.MailSent
	for _, ref := range sent { // newest first: the first mail of a thread is its latest
		if ref.ThreadID == "" || done[ref.ThreadID] {
			continue
		}
		done[ref.ThreadID] = true
		msg, err := r.Message(ctx, ref.ID)
		if err != nil {
			if err := skipMissing(err); err != nil {
				return err
			}
			continue
		}
		threads = append(threads, domain.MailSent{ThreadID: ref.ThreadID, At: msg.ReceivedAt})
		if len(threads) >= maxSentThreads {
			break
		}
	}
	return s.noteSent(ctx, a, threads)
}

// noteSent keeps the owner's mails, and takes the answers in those threads off the
// card: the owner has dealt with them.
func (s *Service) noteSent(ctx context.Context, a domain.MailAccount, sent []domain.MailSent) error {
	if err := s.store.AddMailSent(ctx, a.ID, sent, s.now()); err != nil {
		return err
	}
	for _, m := range sent {
		s.ownerAnswered(ctx, a.ID, m.ThreadID, m.At)
	}
	return nil
}

// readChanges follows the mailbox's change list from where it stopped.
func (s *Service) readChanges(ctx context.Context, a domain.MailAccount, r *Reader) error {
	var added []MessageRef
	historyID, page := a.HistoryID, ""
	for i := 0; i < maxHistoryPages; i++ {
		h, err := r.History(ctx, a.HistoryID, page)
		if err != nil {
			return err
		}
		added = append(added, h.Added...)
		if h.HistoryID != "" {
			historyID = h.HistoryID
		}
		if page = h.NextPage; page == "" {
			break
		}
		if i == maxHistoryPages-1 {
			// More changes wait than one read takes. Moving the saved position
			// to the mailbox's current one would lose them without a word, so
			// start again from a bounded resync instead.
			return fmt.Errorf("%w: too many changes at once", ErrHistoryExpired)
		}
	}
	if len(added) > maxMessagesPerPoll {
		return fmt.Errorf("%w: too many new mails at once", ErrHistoryExpired)
	}
	settings, err := s.store.GetMailSettings(ctx)
	if err != nil {
		return err
	}
	// Mails the owner sent come first, so a thread they just started is known
	// before the answer that arrives in the same batch.
	for _, m := range added {
		if !has(m.Labels, labelSent) || has(m.Labels, labelDraft) {
			continue
		}
		msg, err := r.Message(ctx, m.ID)
		if err != nil {
			if err := skipMissing(err); err != nil {
				return err
			}
			continue
		}
		at := msg.ReceivedAt
		if at.IsZero() {
			at = s.now()
		}
		if err := s.noteSent(ctx, a, []domain.MailSent{{ThreadID: m.ThreadID, At: at}}); err != nil {
			return err
		}
	}
	for _, m := range added {
		if _, err := s.handle(ctx, a, r, m, settings, true); err != nil {
			return err
		}
	}
	return s.store.SetMailAccountState(ctx, a.ID, historyID, domain.MailAccountOK, "", s.now())
}

// resync starts again when the change list is too old to continue from. It is
// bounded: the last two days of the inbox, at most a few notices, and the id
// check keeps anything that was announced before from being announced again.
func (s *Service) resync(ctx context.Context, a domain.MailAccount, r *Reader) error {
	p, err := r.Profile(ctx)
	if err != nil {
		return err
	}
	if err := s.learnSentThreads(ctx, a, r); err != nil {
		return err
	}
	recent, err := r.Find(ctx, resyncLookback, nil, 50)
	if err != nil {
		return err
	}
	settings, err := s.store.GetMailSettings(ctx)
	if err != nil {
		return err
	}
	notices := 0
	for _, m := range recent {
		_, followed, err := s.store.MailThreadSent(ctx, a.ID, m.ThreadID)
		if err != nil {
			return err
		}
		if !followed {
			continue
		}
		notified, err := s.handle(ctx, a, r, m, settings, notices < maxResyncNotices)
		if err != nil {
			return err
		}
		if notified {
			notices++
		}
	}
	return s.store.SetMailAccountState(ctx, a.ID, p.HistoryID, domain.MailAccountOK, "", s.now())
}

// handle looks at one mail that arrived. Only labels and headers are read. It
// says whether a notice was given.
func (s *Service) handle(ctx context.Context, a domain.MailAccount, r *Reader, ref MessageRef, settings domain.MailSettings, mayNotify bool) (bool, error) {
	labels := ref.Labels
	if len(labels) == 0 {
		// A mail found by search has no labels yet: read the headers first.
		m, err := r.Message(ctx, ref.ID)
		if err != nil {
			return false, skipMissing(err)
		}
		labels = m.Labels
	}
	sentAt, followed, err := s.store.MailThreadSent(ctx, a.ID, ref.ThreadID)
	if err != nil {
		return false, err
	}
	switch Classify(labels, followed) {
	case Reply:
		return s.reply(ctx, a, r, ref, sentAt, settings, mayNotify)
	case Updates:
		if err := s.keepUpdate(ctx, a, r, ref); err != nil {
			return false, err
		}
		return false, s.understandMail(ctx, a, r, ref, settings)
	case Other:
		return false, s.understandMail(ctx, a, r, ref, settings)
	default:
		return false, nil
	}
}

// understandMail queues a mail for the assistant when the owner allowed it. Without
// the switch nothing here reads more than before.
func (s *Service) understandMail(ctx context.Context, a domain.MailAccount, r *Reader, ref MessageRef, settings domain.MailSettings) error {
	if !settings.UnderstandMail || s.runner == nil {
		return nil
	}
	msg, err := r.Message(ctx, ref.ID)
	if err != nil {
		return skipMissing(err)
	}
	return s.queueUnderstand(ctx, a, msg)
}

// skipMissing lets a mail that was deleted meanwhile go by; anything else stops the read.
func skipMissing(err error) error {
	if errors.Is(err, ErrTransient) || errors.Is(err, ErrNeedsSignIn) || errors.Is(err, ErrBadClient) {
		return err
	}
	return nil
}

func (s *Service) reply(ctx context.Context, a domain.MailAccount, r *Reader, ref MessageRef, sentAt time.Time, settings domain.MailSettings, mayNotify bool) (bool, error) {
	msg, err := r.Message(ctx, ref.ID)
	if err != nil {
		return false, skipMissing(err)
	}
	notify := mayNotify && s.notifier != nil
	// The owner's own reply from another device is not news.
	if address(msg.From) == address(a.Email) {
		notify = false
	}
	// Only mail that arrives after the owner's own mail in the thread is an answer.
	if !msg.ReceivedAt.IsZero() && !sentAt.IsZero() && !msg.ReceivedAt.After(sentAt) {
		notify = false
	}
	// An out-of-office message or a bulk mail is not an answer from a person.
	if msg.Bulk {
		notify = false
	}
	if notify {
		n, err := s.store.MailNoticesSince(ctx, startOfDay(s.now()))
		if err != nil {
			return false, err
		}
		notify = n < maxNoticesPerDay
	}
	fresh, err := s.store.ClaimMailMessage(ctx, a.ID, ref.ID, notify, s.now())
	if err != nil || !fresh || !notify {
		return false, err
	}
	who := ""
	if settings.NotifySender {
		who = SenderName(msg.From)
	}
	s.notifier.Reply(ctx, "mail:"+a.ID+":"+ref.ID, NoticeText(who, settings.NotifySender), func(delivered bool) {
		at := msg.ReceivedAt
		if at.IsZero() {
			at = s.now()
		}
		s.replyDelivered(context.WithoutCancel(ctx), delivered, domain.MailAnswer{AccountID: a.ID, MessageID: ref.ID, ThreadID: ref.ThreadID, Who: who, At: at})
	})
	return true, nil
}

func (s *Service) keepUpdate(ctx context.Context, a domain.MailAccount, r *Reader, ref MessageRef) error {
	fresh, err := s.store.ClaimMailMessage(ctx, a.ID, ref.ID, false, s.now())
	if err != nil || !fresh {
		return err
	}
	msg, err := r.Message(ctx, ref.ID)
	if err != nil {
		return skipMissing(err)
	}
	received := msg.ReceivedAt
	if received.IsZero() {
		received = s.now()
	}
	return s.store.AddMailKept(ctx, domain.MailKept{AccountID: a.ID, MessageID: ref.ID,
		Sender: cleanText(SenderName(msg.From), 60), Subject: cleanText(msg.Subject, 120), ReceivedAt: received})
}

func startOfDay(t time.Time) time.Time {
	y, m, d := t.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, t.Location())
}

// KeptUpdates are the Updates mails kept in the last days, for the morning card:
// sender and subject only.
func (s *Service) KeptUpdates(ctx context.Context, since time.Time) ([]domain.MailKept, error) {
	return s.store.ListMailKept(ctx, since)
}
