// Package stand is the Stand screen: what waits on the owner and what runs or
// waits on someone else.
//
// An orchestrator states the items only it knows (`ao stand set`, and the
// question it declares with `ao notify-user --waiting`); those are stored. The
// facts AO already has are derived on every read (auto.go) and never copied
// into the table, so they cannot go stale.
//
// A card closes in two ways only: the owner's answer, claimed for that exact
// revision and accepted by the send path, or its orchestrator updating or
// removing it. Nothing else guesses that a card was answered: a reply in the chat
// or in a terminal leaves it open.
//
// Answering an item only sends the owner's words to the orchestrator that owns
// it. AO never performs what an option describes.
package stand

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

// Limits on what an orchestrator may put on the Stand. It is read at a glance
// and on a phone, so long text is refused rather than cut.
const (
	MaxTitleRunes   = 240
	MaxDetailRunes  = 600
	MaxWhoRunes     = 60
	MaxLinkRunes    = 500
	MaxOptions      = 6
	MaxOptionRunes  = 80
	MaxCommandRunes = 2000
	MaxAnswerRunes  = 2000
	// MaxItemsPerProject stops a runaway agent from filling the screen.
	MaxItemsPerProject = 50

	// AnsweredFor is how long an answered item stays visible when its
	// orchestrator neither updates nor removes it.
	AnsweredFor = 4 * time.Hour

	// DoneAnswer is what the "done" button sends.
	DoneAnswer = "Gedaan"
)

var itemIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

// Store is the persistence the service needs. *store.Store satisfies it.
type Store interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
	ListProjects(ctx context.Context) ([]domain.ProjectRecord, error)

	GetStandItem(ctx context.Context, project domain.ProjectID, id string) (domain.StandItem, bool, error)
	ListStandItems(ctx context.Context) ([]domain.StandItem, error)
	UpsertStandItem(ctx context.Context, item domain.StandItem) (domain.StandItem, error)
	SetStandItemOwner(ctx context.Context, project domain.ProjectID, id, revision string, session domain.SessionID) error
	DeleteStandItem(ctx context.Context, project domain.ProjectID, id, revision string) (bool, error)
	DeleteExpiredStandItem(ctx context.Context, project domain.ProjectID, id, revision string) (bool, error)
	ClaimStandItem(ctx context.Context, project domain.ProjectID, id, revision, token, answer string, at time.Time) (domain.StandItem, bool, error)
	AcceptStandClaim(ctx context.Context, project domain.ProjectID, id, revision, token string) (bool, error)
	ReleaseStandClaim(ctx context.Context, project domain.ProjectID, id, revision, token string) error
	LinkStandItemQuestion(ctx context.Context, project domain.ProjectID, id, expected string, session domain.SessionID, askedID, question, revision string) (bool, error)
	UnlinkStandItemQuestion(ctx context.Context, project domain.ProjectID, id, revision string) error
	ClearStandItemsAskedBy(ctx context.Context, session domain.SessionID) error

	ListRunningReviewRuns(ctx context.Context) ([]domain.ReviewRun, error)
	ListPausedReviewRuns(ctx context.Context) ([]domain.ReviewRun, error)
	ListOpenUsageLimitPrompts(ctx context.Context) ([]domain.UsageLimitPrompt, error)
	ListUsageLimitPromptStops(ctx context.Context, windowKey string) ([]domain.UsageLimitStop, error)
	ListAllOpenParkedAutopilotEvents(ctx context.Context) ([]domain.AutopilotEvent, []domain.ProjectID, error)
}

// Sessions reads the derived session views and delivers the owner's answer.
// *sessionsvc.Service satisfies it.
type Sessions interface {
	List(ctx context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error)
	// SendAcknowledged delivers like `ao send` and reports whether the agent
	// acknowledged that exact delivery.
	SendAcknowledged(ctx context.Context, id domain.SessionID, message, deliveryID string) (bool, error)
}

// Replies hears that the owner answered one declared question, which closes it
// only while it is still the open one. *orchestratorwait.Service satisfies it.
type Replies interface {
	AnswerQuestion(ctx context.Context, id domain.SessionID, questionID, text string)
}

// Service stores, derives and answers Stand items.
type Service struct {
	store Store
	clock func() time.Time

	mu       sync.RWMutex
	sessions Sessions
	replies  Replies
}

// Deps configures a Service.
type Deps struct {
	Store    Store
	Sessions Sessions
	Replies  Replies
	Clock    func() time.Time
}

// New constructs the service.
func New(d Deps) *Service {
	s := &Service{store: d.Store, sessions: d.Sessions, replies: d.Replies, clock: d.Clock}
	if s.clock == nil {
		s.clock = func() time.Time { return time.Now().UTC() }
	}
	return s
}

// Bind sets the collaborators built after this service: the notification layer
// reports closed questions to it before the session service exists.
func (s *Service) Bind(sessions Sessions, replies Replies) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sessions, s.replies = sessions, replies
}

func (s *Service) bound() (Sessions, Replies) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.sessions, s.replies
}

// now is truncated to milliseconds, the precision clients show.
func (s *Service) now() time.Time { return s.clock().UTC().Truncate(time.Millisecond) }

// SetInput is what `ao stand set` passes.
type SetInput struct {
	ID      string
	Group   domain.StandGroup
	Title   string
	Detail  string
	Who     string
	Link    string
	Options []domain.StandOption
	Command string
	Confirm bool
}

// SetOutcome reports what Set did.
type SetOutcome string

// The outcomes of Set.
const (
	SetCreated SetOutcome = "created"
	SetUpdated SetOutcome = "updated"
	// SetUnchanged means the identical item is already there; an answer the
	// owner gave stays with it.
	SetUnchanged SetOutcome = "unchanged"
)

// Set creates or updates one item of the calling orchestrator's project.
func (s *Service) Set(ctx context.Context, sessionID domain.SessionID, in SetInput) (domain.StandItem, SetOutcome, error) {
	rec, err := s.orchestrator(ctx, sessionID)
	if err != nil {
		return domain.StandItem{}, "", err
	}
	if err := validateID(in.ID); err != nil {
		return domain.StandItem{}, "", err
	}
	if in.ID == domain.StandWaitingItemID {
		return domain.StandItem{}, "", apierr.Invalid("STAND_ID_RESERVED",
			`The id "waiting" belongs to the question of ao notify-user --waiting; choose another`, nil)
	}
	item, err := normalize(in)
	if err != nil {
		return domain.StandItem{}, "", err
	}
	item.ProjectID, item.SessionID = rec.ProjectID, rec.ID
	return s.upsert(ctx, item)
}

func (s *Service) upsert(ctx context.Context, item domain.StandItem) (domain.StandItem, SetOutcome, error) {
	existing, found, err := s.store.GetStandItem(ctx, item.ProjectID, item.ID)
	if err != nil {
		return domain.StandItem{}, "", err
	}
	now := s.now()
	if found && sameContent(existing, item) && !expired(existing, now) {
		// Re-stating an item must not reopen one the owner already answered.
		if existing.SessionID != item.SessionID {
			if err := s.store.SetStandItemOwner(ctx, item.ProjectID, item.ID, existing.Revision, item.SessionID); err != nil {
				return domain.StandItem{}, "", err
			}
			existing.SessionID = item.SessionID
		}
		return existing, SetUnchanged, nil
	}
	// The question card is not counted or refused: a full Stand must not swallow
	// the orchestrator's question.
	if !found && item.ID != domain.StandWaitingItemID {
		count, err := s.reclaim(ctx, item.ProjectID, now)
		if err != nil {
			return domain.StandItem{}, "", err
		}
		if count >= MaxItemsPerProject {
			return domain.StandItem{}, "", apierr.Conflict("STAND_FULL",
				fmt.Sprintf("The Stand already holds %d items for this project; remove finished ones with ao stand rm", MaxItemsPerProject), nil)
		}
	}
	item.CreatedAt, item.UpdatedAt = now, now
	// Never reused, so an item removed and set again is a new version too.
	item.Revision = uuid.NewString()
	stored, err := s.store.UpsertStandItem(ctx, item)
	if err != nil {
		return domain.StandItem{}, "", err
	}
	// Moved to "others", the item can no longer answer the question it carried.
	if found && stored.Group != domain.StandGroupYou && existing.AskedBy != "" {
		if err := s.store.UnlinkStandItemQuestion(ctx, item.ProjectID, item.ID, stored.Revision); err != nil {
			return domain.StandItem{}, "", err
		}
		stored.AskedBy, stored.AskedID, stored.AskedQuestion = "", "", ""
		if err := s.keepAnswerable(ctx, existing); err != nil {
			return domain.StandItem{}, "", err
		}
	}
	if found {
		return stored, SetUpdated, nil
	}
	return stored, SetCreated, nil
}

// reclaim removes the project's expired items, which no client shows any more,
// and counts the ones left that take up room.
func (s *Service) reclaim(ctx context.Context, project domain.ProjectID, now time.Time) (int, error) {
	items, err := s.store.ListStandItems(ctx)
	if err != nil {
		return 0, err
	}
	count := 0
	for _, item := range items {
		if item.ProjectID != project {
			continue
		}
		if expired(item, now) {
			// Only the version that expired: one set again meanwhile stays.
			deleted, err := s.store.DeleteExpiredStandItem(ctx, project, item.ID, item.Revision)
			if err != nil {
				return 0, err
			}
			if deleted {
				continue
			}
		}
		if item.ID != domain.StandWaitingItemID {
			count++
		}
	}
	return count, nil
}

// Remove deletes one item of the calling orchestrator's project and reports
// whether it existed.
func (s *Service) Remove(ctx context.Context, sessionID domain.SessionID, id string) (bool, error) {
	rec, err := s.orchestrator(ctx, sessionID)
	if err != nil {
		return false, err
	}
	if err := validateID(id); err != nil {
		return false, err
	}
	// Compare-and-delete: should the item be written meanwhile, read it again.
	for range 3 {
		existing, found, err := s.store.GetStandItem(ctx, rec.ProjectID, id)
		if err != nil || !found {
			return false, err
		}
		removed, err := s.store.DeleteStandItem(ctx, rec.ProjectID, id, existing.Revision)
		if err != nil {
			return false, err
		}
		if removed {
			return true, s.keepAnswerable(ctx, existing)
		}
	}
	return false, apierr.Conflict("STAND_ITEM_CHANGED", "This item is changing; try again", nil)
}

// deleteCard removes the version of a card that was just read, if the orchestrator
// declaring or withdrawing a question replaces it.
func (s *Service) deleteCard(ctx context.Context, project domain.ProjectID, id string) error {
	item, found, err := s.store.GetStandItem(ctx, project, id)
	if err != nil || !found {
		return err
	}
	_, err = s.store.DeleteStandItem(ctx, project, id, item.Revision)
	return err
}

// keepAnswerable gives the open question of a card the owner can no longer
// answer a card of its own. Removing the question card itself is left alone.
func (s *Service) keepAnswerable(ctx context.Context, before domain.StandItem) error {
	if before.AskedBy == "" || before.ID == domain.StandWaitingItemID || before.Answered() {
		return nil
	}
	card, _, err := s.store.GetStandItem(ctx, before.ProjectID, domain.StandWaitingItemID)
	if err != nil {
		return err
	}
	return s.questionCard(ctx, before.ProjectID, before.AskedBy, before.AskedQuestion, before.AskedID, card.AskedID)
}

// questionCard puts a question on its own card. An answered card is replaced:
// asking again, even in the same words, is a new question to answer. carried is
// the question the card held before.
func (s *Service) questionCard(ctx context.Context, project domain.ProjectID, session domain.SessionID, question, askedID, carried string) error {
	// A second round replaces a card an answer claimed before it was linked.
	for range 2 {
		existing, found, err := s.store.GetStandItem(ctx, project, domain.StandWaitingItemID)
		if err != nil {
			return err
		}
		if found && existing.Answered() {
			if _, err := s.store.DeleteStandItem(ctx, project, domain.StandWaitingItemID, existing.Revision); err != nil {
				return err
			}
		}
		stored, _, err := s.upsert(ctx, domain.StandItem{
			ProjectID: project, ID: domain.StandWaitingItemID, SessionID: session,
			Group: domain.StandGroupYou, Title: question,
		})
		if err != nil {
			return err
		}
		linked, err := s.link(ctx, stored, session, question, askedID, carried)
		if err != nil || linked {
			return err
		}
		askedID = uuid.NewString()
	}
	return fmt.Errorf("stand: the question card of %s changed while it was written", session)
}

// link makes the checked version of an item the card of a question, unless it
// was claimed or changed meanwhile. A card that takes over a different question
// than the one it carried becomes a new version, so an answer chosen for the
// earlier question is refused instead of answering this one.
func (s *Service) link(ctx context.Context, card domain.StandItem, session domain.SessionID, question, askedID, carried string) (bool, error) {
	revision := card.Revision
	if carried != askedID {
		revision = uuid.NewString()
	}
	return s.store.LinkStandItemQuestion(ctx, card.ProjectID, card.ID, card.Revision, session, askedID, question, revision)
}

// WaitDeclared puts the question of `ao notify-user --waiting` on the Stand and
// records which card carries it, so that answering that card answers it. When
// the orchestrator names the item the question is about, or an item already has
// the question as its title, that item is the card and no second one is made.
// Only an unanswered item that waits on the user can be that card.
func (s *Service) WaitDeclared(ctx context.Context, rec domain.SessionRecord, question, itemID string) error {
	items, err := s.store.ListStandItems(ctx)
	if err != nil {
		return err
	}
	// Declaring the same question again while its card is open keeps its name;
	// anything else is a new question. carried is what each card held until now.
	askedID := uuid.NewString()
	carried := map[string]string{}
	for _, i := range items {
		if i.AskedBy != rec.ID {
			continue
		}
		if i.ProjectID == rec.ProjectID {
			carried[i.ID] = i.AskedID
		}
		if i.AskedQuestion == question && !i.Answered() {
			askedID = i.AskedID
		}
	}
	if err := s.store.ClearStandItemsAskedBy(ctx, rec.ID); err != nil {
		return err
	}
	// An answer claimed before the link was cleared belongs to the earlier
	// asking, so it must not close this one.
	for id, was := range carried {
		if was != askedID {
			continue
		}
		item, found, err := s.store.GetStandItem(ctx, rec.ProjectID, id)
		if err != nil {
			return err
		}
		if found && item.Answered() {
			askedID = uuid.NewString()
		}
	}
	card, found, err := s.coveredBy(ctx, rec.ProjectID, question, itemID)
	if err != nil {
		return err
	}
	if found {
		if err := s.deleteCard(ctx, rec.ProjectID, domain.StandWaitingItemID); err != nil {
			return err
		}
		linked, err := s.link(ctx, card, rec.ID, question, askedID, carried[card.ID])
		if err != nil || linked {
			return err
		}
	}
	return s.questionCard(ctx, rec.ProjectID, rec.ID, question, askedID, carried[domain.StandWaitingItemID])
}

// QuestionOpen reports whether the named question is still the one the session
// has open.
func (s *Service) QuestionOpen(ctx context.Context, session domain.SessionID, questionID string) (bool, error) {
	items, err := s.store.ListStandItems(ctx)
	if err != nil {
		return false, err
	}
	return slices.ContainsFunc(items, func(i domain.StandItem) bool {
		return i.AskedBy == session && i.AskedID == questionID
	}), nil
}

// coveredBy is the item that already is the question's card, if any.
func (s *Service) coveredBy(ctx context.Context, project domain.ProjectID, question, itemID string) (domain.StandItem, bool, error) {
	answerable := func(i domain.StandItem) bool {
		return i.ID != domain.StandWaitingItemID && i.Group == domain.StandGroupYou && !i.Answered()
	}
	if itemID != "" {
		item, found, err := s.store.GetStandItem(ctx, project, itemID)
		if err != nil {
			return domain.StandItem{}, false, err
		}
		if found && answerable(item) {
			return item, true, nil
		}
	}
	items, err := s.store.ListStandItems(ctx)
	if err != nil {
		return domain.StandItem{}, false, err
	}
	for _, i := range items {
		if i.ProjectID == project && answerable(i) && strings.EqualFold(i.Title, question) {
			return i, true, nil
		}
	}
	return domain.StandItem{}, false, nil
}

// WaitWithdrawn removes the question card because the orchestrator took the
// question back. An item that carried the question stays, as an ordinary item.
func (s *Service) WaitWithdrawn(ctx context.Context, rec domain.SessionRecord) (bool, error) {
	if err := s.store.ClearStandItemsAskedBy(ctx, rec.ID); err != nil {
		return false, err
	}
	item, found, err := s.store.GetStandItem(ctx, rec.ProjectID, domain.StandWaitingItemID)
	if err != nil || !found || item.SessionID != rec.ID {
		return false, err
	}
	return s.store.DeleteStandItem(ctx, rec.ProjectID, domain.StandWaitingItemID, item.Revision)
}

// WaitClosed records that the session's question closed elsewhere, such as by a
// reply in the chat: no card carries it any more. The card itself stays, since
// nothing says which card that reply answered; its orchestrator updates or
// removes it.
func (s *Service) WaitClosed(ctx context.Context, sessionID domain.SessionID) {
	if s == nil {
		return
	}
	if err := s.store.ClearStandItemsAskedBy(ctx, sessionID); err != nil {
		slog.Default().Warn("stand: unlink closed question", "session", sessionID, "err", err)
	}
}

// AnswerKind says which control the owner used.
type AnswerKind string

// The ways to answer an item.
const (
	AnswerOption AnswerKind = "option"
	AnswerDone   AnswerKind = "done"
	AnswerText   AnswerKind = "text"
)

// AnswerInput is the owner's answer.
type AnswerInput struct {
	Kind AnswerKind
	// Option is the index of the picked option.
	Option int
	Text   string
	// Revision is the version of the item the owner saw. Only that version is
	// answered.
	Revision string
}

// Message is the line an answer reaches the orchestrator as.
func Message(title, answer string) string {
	return fmt.Sprintf("Antwoord op '%s': %s", title, answer)
}

func changedItem() error {
	return apierr.Conflict("STAND_ITEM_CHANGED", "This item changed; read it again before you answer", nil)
}

func answeredItem() error {
	return apierr.Conflict("STAND_ITEM_ANSWERED", "This item was already answered", nil)
}

// Answer sends the owner's answer to the item's orchestrator. It only sends the
// words; it never performs what they describe.
//
// The send claims exactly the version of the item the owner saw, under its own
// token. The card closes only when the agent acknowledges that exact delivery. A
// named refusal releases the claim; anything else, including a harness that
// cannot acknowledge, leaves the card open, claimed and unconfirmed, so it is not
// sent twice. Only an acknowledged answer closes the notify-user question the
// card carried when it was claimed.
func (s *Service) Answer(ctx context.Context, project domain.ProjectID, id string, in AnswerInput) (domain.StandItem, error) {
	sessions, replies := s.bound()
	if sessions == nil {
		return domain.StandItem{}, apierr.Conflict("STAND_NOT_READY", "AO is still starting; try again in a moment", nil)
	}
	if in.Revision == "" {
		return domain.StandItem{}, apierr.Invalid("STAND_REVISION_REQUIRED", "Say which version of the item is answered", nil)
	}
	seen, found, err := s.store.GetStandItem(ctx, project, id)
	if err != nil {
		return domain.StandItem{}, err
	}
	now := s.now()
	if !found || expired(seen, now) {
		return domain.StandItem{}, apierr.NotFound("STAND_ITEM_NOT_FOUND", "This item is no longer on the Stand")
	}
	if seen.Revision != in.Revision {
		return domain.StandItem{}, changedItem()
	}
	if seen.Answered() {
		return domain.StandItem{}, answeredItem()
	}
	answer, err := answerText(seen, in)
	if err != nil {
		return domain.StandItem{}, err
	}
	owner, err := s.liveOwner(ctx, seen)
	if err != nil {
		return domain.StandItem{}, err
	}
	token := uuid.NewString()
	item, claimed, err := s.store.ClaimStandItem(ctx, project, id, in.Revision, token, answer, now)
	if err != nil {
		return domain.StandItem{}, err
	}
	if !claimed {
		// Replaced, removed or answered between the read and the claim.
		current, found, err := s.store.GetStandItem(ctx, project, id)
		if err != nil {
			return domain.StandItem{}, err
		}
		if found && current.Revision == in.Revision {
			return domain.StandItem{}, answeredItem()
		}
		return domain.StandItem{}, changedItem()
	}

	// Delivered the way `ao send` delivers, not as a typed user message, so no
	// terminal hook takes it for a reply to whatever the orchestrator asks by
	// then.
	acknowledged, err := sessions.SendAcknowledged(ctx, owner, Message(item.Title, answer), "stand-answer:"+token)
	if err != nil {
		if notDelivered(err) {
			if releaseErr := s.store.ReleaseStandClaim(context.WithoutCancel(ctx), project, id, in.Revision, token); releaseErr != nil {
				slog.Default().Warn("stand: release unsent answer", "project", project, "item", id, "err", releaseErr)
			}
			return domain.StandItem{}, err
		}
		slog.Default().Warn("stand: answer delivery unconfirmed", "project", project, "item", id, "err", err)
		return item, nil
	}
	if !acknowledged {
		return item, nil
	}
	if _, err := s.store.AcceptStandClaim(context.WithoutCancel(ctx), project, id, in.Revision, token); err != nil {
		slog.Default().Warn("stand: record accepted answer", "project", project, "item", id, "err", err)
		return item, nil
	}
	item.Unconfirmed = false
	if owner != item.SessionID {
		if err := s.store.SetStandItemOwner(ctx, project, id, in.Revision, owner); err != nil {
			slog.Default().Warn("stand: record answering owner", "project", project, "item", id, "err", err)
		}
		item.SessionID = owner
	}
	if item.AskedBy == owner && replies != nil {
		replies.AnswerQuestion(ctx, owner, item.AskedID, answer)
	}
	return item, nil
}

// notDelivered reports whether a send error proves nothing reached the agent. A
// refusal AO names comes before anything is written to the agent; an
// unconfirmed terminal write, or an error it does not name, may have come after.
func notDelivered(err error) bool {
	var refusal *apierr.Error
	return errors.As(err, &refusal) && refusal.Kind != apierr.KindInternal && refusal.Code != "SESSION_DELIVERY_UNCONFIRMED"
}

// liveOwner is the orchestrator an answer goes to: the one that set the item,
// or the project's current orchestrator when that one ended.
func (s *Service) liveOwner(ctx context.Context, item domain.StandItem) (domain.SessionID, error) {
	rec, ok, err := s.store.GetSession(ctx, item.SessionID)
	if err != nil {
		return "", fmt.Errorf("stand: read session %s: %w", item.SessionID, err)
	}
	if ok && !rec.IsTerminated {
		return rec.ID, nil
	}
	all, err := s.store.ListAllSessions(ctx)
	if err != nil {
		return "", fmt.Errorf("stand: list sessions: %w", err)
	}
	if id, ok := currentOrchestrators(all)[item.ProjectID]; ok {
		return id, nil
	}
	return "", apierr.Conflict("STAND_NO_ORCHESTRATOR", "This project has no running orchestrator to answer; start one first", nil)
}

// currentOrchestrators is the newest live orchestrator of each project.
func currentOrchestrators(sessions []domain.SessionRecord) map[domain.ProjectID]domain.SessionID {
	newest := map[domain.ProjectID]domain.SessionRecord{}
	for _, rec := range sessions {
		if rec.Kind != domain.KindOrchestrator || rec.IsTerminated {
			continue
		}
		if cur, ok := newest[rec.ProjectID]; !ok || rec.CreatedAt.After(cur.CreatedAt) {
			newest[rec.ProjectID] = rec
		}
	}
	out := make(map[domain.ProjectID]domain.SessionID, len(newest))
	for project, rec := range newest {
		out[project] = rec.ID
	}
	return out
}

// Item is a stored item with the name of its project.
type Item struct {
	domain.StandItem
	ProjectName string
}

// AutoItem is a derived item with the name of its project.
type AutoItem struct {
	domain.StandAutoItem
	ProjectName string
}

// View is the Stand as a client reads it.
type View struct {
	Items []Item
	Auto  []AutoItem
}

// ListFilter narrows the Stand. Both fields empty is every project.
type ListFilter struct {
	ProjectID domain.ProjectID
	// SessionID narrows to the project of that session, which is how an
	// orchestrator reads its own Stand.
	SessionID domain.SessionID
}

// List returns the Stand: stored items, oldest first, and the derived ones.
func (s *Service) List(ctx context.Context, filter ListFilter) (View, error) {
	if filter.SessionID != "" {
		rec, ok, err := s.store.GetSession(ctx, filter.SessionID)
		if err != nil {
			return View{}, fmt.Errorf("stand: read session %s: %w", filter.SessionID, err)
		}
		if !ok {
			return View{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
		}
		filter.ProjectID = rec.ProjectID
	}
	projects, err := s.store.ListProjects(ctx)
	if err != nil {
		return View{}, fmt.Errorf("stand: list projects: %w", err)
	}
	names := make(map[domain.ProjectID]string, len(projects))
	for _, p := range projects {
		name := strings.TrimSpace(p.DisplayName)
		if name == "" {
			name = p.ID
		}
		names[domain.ProjectID(p.ID)] = name
	}
	all, err := s.store.ListAllSessions(ctx)
	if err != nil {
		return View{}, fmt.Errorf("stand: list sessions: %w", err)
	}
	items, err := s.listItems(ctx, filter.ProjectID, names, all)
	if err != nil {
		return View{}, err
	}
	auto, err := s.listAuto(ctx, filter.ProjectID, names, items)
	if err != nil {
		return View{}, err
	}
	return View{Items: items, Auto: auto}, nil
}

func (s *Service) listItems(ctx context.Context, project domain.ProjectID, names map[domain.ProjectID]string, all []domain.SessionRecord) ([]Item, error) {
	stored, err := s.store.ListStandItems(ctx)
	if err != nil {
		return nil, err
	}
	live := map[domain.SessionID]bool{}
	for _, rec := range all {
		live[rec.ID] = !rec.IsTerminated
	}
	current := currentOrchestrators(all)
	now := s.now()
	out := make([]Item, 0, len(stored))
	for _, item := range stored {
		name, active := names[item.ProjectID]
		if !active || (project != "" && item.ProjectID != project) || expired(item, now) {
			continue
		}
		if !live[item.SessionID] {
			// Items pass to the project's next orchestrator, which can update or
			// remove them; with none, nobody can act and they are not shown.
			owner, ok := current[item.ProjectID]
			if !ok {
				continue
			}
			item.SessionID = owner
		}
		out = append(out, Item{StandItem: item, ProjectName: name})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func (s *Service) orchestrator(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return domain.SessionRecord{}, fmt.Errorf("stand: read session %s: %w", id, err)
	}
	if !ok {
		return domain.SessionRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if rec.Kind != domain.KindOrchestrator {
		return domain.SessionRecord{}, apierr.Invalid("NOT_AN_ORCHESTRATOR",
			"Only a project orchestrator can change the Stand; a worker reports to its orchestrator", nil)
	}
	if rec.IsTerminated {
		return domain.SessionRecord{}, apierr.Conflict("SESSION_TERMINATED", "The orchestrator session has ended", nil)
	}
	return rec, nil
}

// expired hides an answered item after a while. One whose delivery is not known
// stays until its orchestrator updates or removes it, so it is not lost unseen.
func expired(item domain.StandItem, now time.Time) bool {
	return item.Answered() && !item.Unconfirmed && now.Sub(item.AnsweredAt) >= AnsweredFor
}

func sameContent(a, b domain.StandItem) bool {
	return a.Group == b.Group && a.Title == b.Title && a.Detail == b.Detail && a.Who == b.Who &&
		a.Link == b.Link && a.Command == b.Command && a.Confirm == b.Confirm && slices.Equal(a.Options, b.Options)
}

func validateID(id string) error {
	if !itemIDPattern.MatchString(id) {
		return apierr.Invalid("STAND_ID_INVALID",
			"The item id must be 1-64 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit", nil)
	}
	return nil
}

func normalize(in SetInput) (domain.StandItem, error) {
	item := domain.StandItem{
		ID: in.ID, Group: in.Group, Confirm: in.Confirm,
		Title: singleLine(in.Title), Who: singleLine(in.Who), Link: strings.TrimSpace(in.Link),
		Detail: block(in.Detail), Command: block(in.Command),
	}
	if !item.Group.Valid() {
		return item, apierr.Invalid("STAND_GROUP_INVALID", `The group must be "you" or "others"`, nil)
	}
	if item.Title == "" {
		return item, apierr.Invalid("STAND_TITLE_REQUIRED", "A title is required", nil)
	}
	for _, limit := range []struct {
		field, value string
		max          int
	}{
		{"title", item.Title, MaxTitleRunes},
		{"detail", item.Detail, MaxDetailRunes},
		{"who", item.Who, MaxWhoRunes},
		{"link", item.Link, MaxLinkRunes},
		{"command", item.Command, MaxCommandRunes},
	} {
		if utf8.RuneCountInString(limit.value) > limit.max {
			return item, tooLong(limit.field, limit.max)
		}
	}
	if item.Link != "" && !validLink(item.Link) {
		return item, apierr.Invalid("STAND_LINK_INVALID", "The link must be an http, https or ao:// address", nil)
	}
	if len(in.Options) > MaxOptions {
		return item, apierr.Invalid("STAND_TOO_MANY_OPTIONS", fmt.Sprintf("An item takes at most %d options", MaxOptions), nil)
	}
	if item.Group != domain.StandGroupYou && (len(in.Options) > 0 || in.Confirm) {
		return item, apierr.Invalid("STAND_OPTIONS_NEED_YOU", `Options and confirm belong to an item of group "you"`, nil)
	}
	recommended := 0
	seen := map[string]bool{}
	for _, option := range in.Options {
		label := singleLine(option.Label)
		if label == "" {
			return item, apierr.Invalid("STAND_OPTION_EMPTY", "An option needs a label", nil)
		}
		if utf8.RuneCountInString(label) > MaxOptionRunes {
			return item, tooLong("option", MaxOptionRunes)
		}
		if seen[strings.ToLower(label)] {
			return item, apierr.Invalid("STAND_OPTION_DUPLICATE", "Two options have the same label", nil)
		}
		seen[strings.ToLower(label)] = true
		if option.Recommended {
			recommended++
		}
		item.Options = append(item.Options, domain.StandOption{Label: label, Recommended: option.Recommended})
	}
	if recommended > 1 {
		return item, apierr.Invalid("STAND_ONE_RECOMMENDED", "Mark at most one option as recommended", nil)
	}
	return item, nil
}

func tooLong(field string, limit int) error {
	return apierr.Invalid("STAND_TEXT_TOO_LONG", fmt.Sprintf("The %s must be at most %d characters", field, limit), nil)
}

func validLink(link string) bool {
	if strings.ContainsFunc(link, unicode.IsSpace) {
		return false
	}
	parsed, err := url.Parse(link)
	if err != nil {
		return false
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https", "ao":
		return parsed.Host != ""
	}
	return false
}

// hidden reports a rune that changes what a reader sees without being visible:
// control characters and bidirectional or other format controls. In a command
// the owner copies, such a rune could make it read differently than it runs.
func hidden(r rune) bool {
	return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || r == '\u2028' || r == '\u2029'
}

// singleLine turns agent text into one safe line.
func singleLine(text string) string {
	return strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		if hidden(r) {
			return ' '
		}
		return r
	}, text)), " ")
}

// block keeps line breaks and tabs and drops every other hidden character.
func block(text string) string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		if r != '\n' && r != '\t' && hidden(r) {
			return -1
		}
		return r
	}, text))
}

func answerText(item domain.StandItem, in AnswerInput) (string, error) {
	switch in.Kind {
	case AnswerOption:
		if in.Option < 0 || in.Option >= len(item.Options) {
			return "", apierr.Invalid("STAND_OPTION_UNKNOWN", "This item has no such option", nil)
		}
		return item.Options[in.Option].Label, nil
	case AnswerDone:
		return DoneAnswer, nil
	case AnswerText:
		text := block(in.Text)
		if text == "" {
			return "", apierr.Invalid("STAND_ANSWER_REQUIRED", "Write an answer first", nil)
		}
		if utf8.RuneCountInString(text) > MaxAnswerRunes {
			return "", tooLong("answer", MaxAnswerRunes)
		}
		return text, nil
	default:
		return "", apierr.Invalid("STAND_ANSWER_KIND_INVALID", `The answer kind must be "option", "done" or "text"`, nil)
	}
}
