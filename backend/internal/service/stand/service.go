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

	"github.com/aoagents/agent-orchestrator/backend/internal/autopilotlearn"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/usagelimit"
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
	// MaxItemsPerProject stops a runaway agent from filling the screen.
	MaxItemsPerProject = 50

	// AnsweredFor is how long an answered item stays visible when its
	// orchestrator neither updates nor removes it.
	AnsweredFor = 24 * time.Hour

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
	RunningConversationTurnID(ctx context.Context, session domain.SessionID) (string, error)
	SessionHoldingConversationTurn(ctx context.Context, turnID string) (domain.SessionID, error)
	UpsertStandItem(ctx context.Context, item domain.StandItem) (domain.StandItem, error)
	SetStandItemOwner(ctx context.Context, project domain.ProjectID, id, revision string, session domain.SessionID) error
	SetStandItemFiling(ctx context.Context, item domain.StandItem) (domain.StandItem, bool, error)
	TouchStandItem(ctx context.Context, project domain.ProjectID, id, revision string, at time.Time) (bool, error)
	DeleteStandItem(ctx context.Context, project domain.ProjectID, id, revision string) (bool, error)
	EraseStandItem(ctx context.Context, project domain.ProjectID, id, revision string) (bool, error)
	DeleteExpiredStandItem(ctx context.Context, project domain.ProjectID, id, revision string) (bool, error)
	ClaimStandItem(ctx context.Context, project domain.ProjectID, id, revision, token, answer string, at time.Time) (domain.StandItem, bool, error)
	AcceptStandClaim(ctx context.Context, project domain.ProjectID, id, revision, token string) (bool, error)
	ReleaseStandClaim(ctx context.Context, project domain.ProjectID, id, revision, token string) error

	ListRunningReviewRuns(ctx context.Context) ([]domain.ReviewRun, error)
	ListPausedReviewRuns(ctx context.Context) ([]domain.ReviewRun, error)
	ListAllOpenParkedAutopilotEvents(ctx context.Context) ([]domain.AutopilotEvent, []domain.ProjectID, error)
	ListOpenAutopilotRuns(ctx context.Context) ([]domain.AutopilotRun, error)
}

// Sessions reads the derived session views and delivers the owner's answer.
// *sessionsvc.Service satisfies it.
type Sessions interface {
	List(ctx context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error)
	SendWithOptions(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment, options ports.MessageDeliveryOptions) error
	// StageAttachments writes the owner's pasted files into the session's
	// workspace, as a chat message's attachments are, and returns their paths.
	StageAttachments(ctx context.Context, id domain.SessionID, attachments []ports.SpawnAttachment) ([]string, error)
}

// UsagePrompts lists the switch-or-wait questions the owner can still answer.
// *usagelimit.Service satisfies it.
type UsagePrompts interface {
	ListPrompts(ctx context.Context) ([]usagelimit.Prompt, error)
}

// Learner hears the owner's decisions on cards, so Autopilot can learn from
// them. It must be quick. *autopilotlearn.Service satisfies it.
type Learner interface {
	RecordCard(answer autopilotlearn.CardAnswer)
}

// Observer hears about changes to stored items, so something that reacts to the
// Stand (a phone notification) needs no loop that reads it. Both calls happen
// after the change is stored and must return quickly and never fail the change.
type Observer interface {
	// ItemSet reports an item that was written. created is true for a new item
	// and for one set again after the owner answered it, false for an edit.
	ItemSet(item domain.StandItem, created bool)
	// ItemClosed reports an item that is answered, dismissed or removed.
	ItemClosed(project domain.ProjectID, id string)
}

// Assistant is the personal assistant as the Stand sees it: its chat owns the
// cards under domain.AssistantProjectID, and it hears the owner's answers on them.
// *assistant.Service satisfies it.
type Assistant interface {
	// SessionID is the assistant's chat, empty while it has none.
	SessionID() domain.SessionID
	// AnswerNote acts on an answer (it may deliver a task the card asked for) and
	// returns one line about the real result, which goes in the one message the
	// assistant's chat gets. It is called before that message is sent.
	AnswerNote(ctx context.Context, item domain.StandItem, answer string) string
	// CardAnswered is told about a card answer that was sent.
	CardAnswered(ctx context.Context, item domain.StandItem)
}

// Service stores, derives and answers Stand items.
type Service struct {
	store Store
	clock func() time.Time

	mu       sync.RWMutex
	sessions Sessions
	learner  Learner
	observer Observer
	// usagePrompts is built after this service, so it is bound by SetUsagePrompts.
	usagePrompts UsagePrompts
	assistant    Assistant
	// systemAnswerer acts on answers to the app's own cards.
	systemAnswerer SystemAnswerer
}

// Deps configures a Service.
type Deps struct {
	Store    Store
	Sessions Sessions
	Clock    func() time.Time
}

// New constructs the service.
func New(d Deps) *Service {
	s := &Service{store: d.Store, sessions: d.Sessions, clock: d.Clock}
	if s.clock == nil {
		s.clock = func() time.Time { return time.Now().UTC() }
	}
	return s
}

// Bind sets the session service, which is built after this one.
func (s *Service) Bind(sessions Sessions) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sessions = sessions
}

// SetLearner binds who learns from the owner's answers. Optional.
func (s *Service) SetLearner(learner Learner) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.learner = learner
}

// SetObserver binds who hears about changes to stored items. Optional.
func (s *Service) SetObserver(observer Observer) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.observer = observer
}

func (s *Service) observe(f func(Observer)) {
	s.mu.RLock()
	observer := s.observer
	s.mu.RUnlock()
	if observer != nil {
		f(observer)
	}
}

// SetUsagePrompts binds where the open usage-limit questions come from. Without
// it the Stand shows none.
func (s *Service) SetUsagePrompts(prompts UsagePrompts) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.usagePrompts = prompts
}

// learn records a sent answer that decided something: a picked option or the
// owner's own words. "Done" decides nothing. item is the version the claim took.
func (s *Service) learn(item domain.StandItem, owner domain.SessionID, kind AnswerKind, answer string) {
	s.mu.RLock()
	learner := s.learner
	s.mu.RUnlock()
	if learner == nil || kind == AnswerDone || item.Group != domain.StandGroupYou || item.ProjectID == domain.AssistantProjectID {
		return
	}
	card := autopilotlearn.CardAnswer{
		Project: string(item.ProjectID), Session: string(owner), Item: item.ID, Revision: item.Revision,
		Title: item.Title, Detail: item.Detail, Answer: answer, At: item.AnsweredAt,
	}
	for _, option := range item.Options {
		card.Options = append(card.Options, option.Label)
		if option.Recommended {
			card.Recommendation = option.Label
		}
	}
	learner.RecordCard(card)
}

// SetAssistant binds the personal assistant, which is built after this service.
func (s *Service) SetAssistant(a Assistant) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.assistant = a
}

// assistantSession is the assistant's chat, or empty.
func (s *Service) assistantSession() domain.SessionID {
	s.mu.RLock()
	a := s.assistant
	s.mu.RUnlock()
	if a == nil {
		return ""
	}
	return a.SessionID()
}

func (s *Service) bound() Sessions {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.sessions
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
	// Category and Due are optional; see domain.StandItem.
	Category domain.StandCategory
	Due      string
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
	if domain.IsStandQuestionID(in.ID) {
		return domain.StandItem{}, "", apierr.Invalid("STAND_ID_RESERVED",
			`Ids starting with "waiting." belong to ao notify-user --waiting; choose another`, nil)
	}
	if err := validateID(in.ID); err != nil {
		return domain.StandItem{}, "", err
	}
	item, err := normalize(in)
	if err != nil {
		return domain.StandItem{}, "", err
	}
	item.ProjectID, item.SessionID = rec.ProjectID, rec.ID
	return s.upsert(ctx, item)
}

// systemOwner marks a notice the app itself put on the Stand. No chat owns it, so
// it shows while the assistant is off, and the owner clears it with Dismiss.
const systemOwner domain.SessionID = "system"

// SetNotice puts one plain notice (no options) on the Stand under the assistant's
// place, without any chat. The mail sign-in uses it for a card that must appear
// with the assistant switched off.
func (s *Service) SetNotice(ctx context.Context, in SetInput) (domain.StandItem, error) {
	if err := validateID(in.ID); err != nil {
		return domain.StandItem{}, err
	}
	in.Group, in.Category, in.Options, in.Confirm, in.Command = domain.StandGroupYou, domain.StandCategoryInfo, nil, false, ""
	item, err := normalize(in)
	if err != nil {
		return domain.StandItem{}, err
	}
	item.ProjectID, item.SessionID = domain.AssistantProjectID, systemOwner
	stored, _, err := s.upsert(ctx, item)
	return stored, err
}

// SystemInput is a card the app itself puts on the Stand (no chat behind it). Its
// options either answer (handled by the SystemAnswerer) or open a card or the deck.
type SystemInput struct {
	ID       string
	Category domain.StandCategory
	Title    string
	Detail   string
	Options  []domain.StandOption
}

// SystemAnswerer acts on the owner's answer to a card the app itself put. No chat
// is told; the answer is whatever the chosen option says.
type SystemAnswerer interface {
	SystemAnswered(ctx context.Context, item domain.StandItem, answer string)
}

// SetSystemAnswerer registers who acts on answers to the app's own cards.
func (s *Service) SetSystemAnswerer(a SystemAnswerer) {
	s.mu.Lock()
	s.systemAnswerer = a
	s.mu.Unlock()
}

// SetSystem puts a card of the app itself on the Stand under the assistant's place,
// with options. Unlike SetNotice it may ask a question; the answer goes to the
// SystemAnswerer and never to a chat.
func (s *Service) SetSystem(ctx context.Context, in SystemInput) (domain.StandItem, SetOutcome, error) {
	if err := validateID(in.ID); err != nil {
		return domain.StandItem{}, "", err
	}
	item, err := normalize(SetInput{ID: in.ID, Group: domain.StandGroupYou, Category: in.Category, Title: in.Title, Detail: in.Detail, Options: in.Options})
	if err != nil {
		return domain.StandItem{}, "", err
	}
	for i := range item.Options { // normalize keeps the order and the count
		item.Options[i].OpenProject, item.Options[i].OpenItem, item.Options[i].Deck = in.Options[i].OpenProject, in.Options[i].OpenItem, in.Options[i].Deck
	}
	item.ProjectID, item.SessionID = domain.AssistantProjectID, systemOwner
	return s.upsert(ctx, item)
}

// answerSystem takes the owner's answer to one of the app's own cards. The card is
// closed for the answer, the SystemAnswerer acts, and nothing is sent to any chat.
func (s *Service) answerSystem(ctx context.Context, seen domain.StandItem, in AnswerInput, answer string) (domain.StandItem, error) {
	s.mu.RLock()
	handler := s.systemAnswerer
	s.mu.RUnlock()
	if handler == nil || in.Kind != AnswerOption {
		return domain.StandItem{}, apierr.Conflict("STAND_SYSTEM_CARD", "Deze kaart neemt alleen een keuze van de knoppen aan.", nil)
	}
	if seen.Options[in.Option].Opens() {
		return domain.StandItem{}, apierr.Invalid("STAND_OPTION_OPENS", "This option opens a card; it is not an answer", nil)
	}
	token := uuid.NewString()
	item, claimed, err := s.store.ClaimStandItem(ctx, seen.ProjectID, seen.ID, in.Revision, token, answer, s.now())
	if err != nil {
		return domain.StandItem{}, err
	}
	if !claimed {
		return domain.StandItem{}, changedItem()
	}
	s.observe(func(o Observer) { o.ItemClosed(seen.ProjectID, seen.ID) })
	handler.SystemAnswered(context.WithoutCancel(ctx), item, answer)
	if _, err := s.store.AcceptStandClaim(context.WithoutCancel(ctx), seen.ProjectID, seen.ID, in.Revision, token); err != nil {
		slog.Default().Warn("stand: record a system answer", "item", seen.ID, "err", err)
	}
	item.Unconfirmed = false
	return item, nil
}

// NoticeOpen says whether a notice put by SetNotice is still on the Stand (the
// owner may have dismissed it).
func (s *Service) NoticeOpen(ctx context.Context, id string) bool {
	item, found, err := s.store.GetStandItem(ctx, domain.AssistantProjectID, id)
	return err == nil && found && item.SessionID == systemOwner
}

// RemoveNotice takes a notice put by SetNotice off the Stand, if it is still there.
func (s *Service) RemoveNotice(ctx context.Context, id string) error {
	return s.removeNotice(ctx, id, false)
}

// EraseNotice is RemoveNotice for a notice that holds mail text: the row is also
// overwritten in the database file and the log is truncated.
func (s *Service) EraseNotice(ctx context.Context, id string) error {
	return s.removeNotice(ctx, id, true)
}

func (s *Service) removeNotice(ctx context.Context, id string, erase bool) error {
	for range 3 {
		existing, found, err := s.store.GetStandItem(ctx, domain.AssistantProjectID, id)
		if err != nil || !found || existing.SessionID != systemOwner {
			return err
		}
		del := s.store.DeleteStandItem
		if erase {
			del = s.store.EraseStandItem
		}
		removed, err := del(ctx, domain.AssistantProjectID, id, existing.Revision)
		if err != nil {
			return err
		}
		if removed {
			s.observe(func(o Observer) { o.ItemClosed(domain.AssistantProjectID, id) })
			return nil
		}
	}
	return nil
}

func (s *Service) upsert(ctx context.Context, item domain.StandItem) (domain.StandItem, SetOutcome, error) {
	existing, found, err := s.store.GetStandItem(ctx, item.ProjectID, item.ID)
	if err != nil {
		return domain.StandItem{}, "", err
	}
	now := s.now()
	if found && sameContent(existing, item) && !expired(existing, now) {
		// Re-stating an item must not reopen one the owner already answered, and
		// neither must filing it under another section or due day.
		if existing.Category != item.Category || existing.Due != item.Due {
			filed := existing
			filed.SessionID, filed.Category, filed.Due = item.SessionID, item.Category, item.Due
			stored, ok, err := s.store.SetStandItemFiling(ctx, filed)
			if err != nil {
				return domain.StandItem{}, "", err
			}
			if !ok {
				return domain.StandItem{}, "", apierr.Conflict("STAND_ITEM_CHANGED", "This item is changing; try again", nil)
			}
			s.observe(func(o Observer) { o.ItemSet(stored, false) })
			return stored, SetUpdated, nil
		}
		if existing.SessionID != item.SessionID {
			if err := s.store.SetStandItemOwner(ctx, item.ProjectID, item.ID, existing.Revision, item.SessionID); err != nil {
				return domain.StandItem{}, "", err
			}
			existing.SessionID = item.SessionID
		}
		return existing, SetUnchanged, nil
	}
	// A question card is not counted or refused: a full Stand must not swallow
	// the orchestrator's question.
	if !found && !domain.IsStandQuestionID(item.ID) {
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
	// Only a write that changes the card moves its source: restating it unchanged
	// leaves it pointing at the turn that explained it. A card is written even
	// when the turn cannot be read.
	item.SourceSessionID = item.SessionID
	if item.SourceTurnID, err = s.store.RunningConversationTurnID(ctx, item.SessionID); err != nil {
		slog.Default().Warn("stand: read the turn that wrote an item", "project", item.ProjectID, "item", item.ID, "err", err)
		item.SourceTurnID = ""
	}
	// Never reused, so an item removed and set again is a new version too.
	item.Revision = uuid.NewString()
	stored, err := s.store.UpsertStandItem(ctx, item)
	if err != nil {
		return domain.StandItem{}, "", err
	}
	// A new item, or one set again after the owner answered it, is a new ask.
	// Setting an open item again is an edit and asks nothing new.
	created := !found || existing.Answered()
	s.observe(func(o Observer) { o.ItemSet(stored, created) })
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
		if !domain.IsStandQuestionID(item.ID) {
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
	// A question card's id carries a session id, which an item slug may not.
	if !domain.IsStandQuestionID(id) {
		if err := validateID(id); err != nil {
			return false, err
		}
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
			s.observe(func(o Observer) { o.ItemClosed(rec.ProjectID, id) })
			return true, nil
		}
	}
	return false, apierr.Conflict("STAND_ITEM_CHANGED", "This item is changing; try again", nil)
}

// WaitDeclared puts the question of `ao notify-user --waiting` on its own card,
// one per orchestrator. New words are a new, open version; the same words change
// nothing, whether that version is open, being answered or answered.
func (s *Service) WaitDeclared(ctx context.Context, rec domain.SessionRecord, question string) error {
	_, _, err := s.upsert(ctx, domain.StandItem{
		ProjectID: rec.ProjectID, ID: domain.StandQuestionID(rec.ID), SessionID: rec.ID,
		Group: domain.StandGroupYou, Title: question,
	})
	return err
}

// WaitWithdrawn removes the orchestrator's question card because it took the
// question back.
func (s *Service) WaitWithdrawn(ctx context.Context, rec domain.SessionRecord) (bool, error) {
	id := domain.StandQuestionID(rec.ID)
	item, found, err := s.store.GetStandItem(ctx, rec.ProjectID, id)
	if err != nil || !found {
		return false, err
	}
	deleted, err := s.store.DeleteStandItem(ctx, rec.ProjectID, id, item.Revision)
	if err == nil && deleted {
		s.observe(func(o Observer) { o.ItemClosed(rec.ProjectID, id) })
	}
	return deleted, err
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
	// Attachments are files (pasted screenshots) that travel with a text answer.
	Attachments []ports.SpawnAttachment
	// Revision is the version of the item the owner saw. Only that version is
	// answered.
	Revision string
}

// Message is the line an answer reaches the orchestrator as.
func Message(title, answer string) string {
	return fmt.Sprintf("Antwoord op '%s': %s", title, answer)
}

// attachmentsOnlyAnswer is the answer of a reply that is only pasted files.
const attachmentsOnlyAnswer = "(bijlage)"

// withAttachmentReferences names staged files the way a chat message does, so the
// orchestrator reads them from its workspace.
func withAttachmentReferences(message string, refs []string) string {
	if len(refs) == 0 {
		return message
	}
	var b strings.Builder
	b.WriteString(message)
	b.WriteString("\n\nAttached files (read these files in the workspace for context):")
	for _, ref := range refs {
		b.WriteString("\n- ")
		b.WriteString(ref)
	}
	return b.String()
}

func changedItem() error {
	return apierr.Conflict("STAND_ITEM_CHANGED", "This item changed; read it again first", nil)
}

func answeredItem() error {
	return apierr.Conflict("STAND_ITEM_ANSWERED", "This item was already answered", nil)
}

// Answer sends the owner's answer to the item's orchestrator. It only sends the
// words: it performs nothing, removes no card and touches no notify-user wait.
//
// The version of the item the owner saw is marked answered before the send, so
// it is sent once. A named refusal reopens that version. Any other failure leaves
// it answered and unconfirmed. A newer version of the item is never touched.
func (s *Service) Answer(ctx context.Context, project domain.ProjectID, id string, in AnswerInput) (domain.StandItem, error) {
	sessions := s.bound()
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
	if seen.SessionID == systemOwner && seen.ProjectID == domain.AssistantProjectID {
		return s.answerSystem(ctx, seen, in, answer)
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

	// The owner answered: nothing about this item is sent to a phone any more.
	s.observe(func(o Observer) { o.ItemClosed(project, id) })

	// Delivered the way `ao send` delivers, not as a typed user message, so no
	// terminal hook takes it for a reply to whatever the orchestrator asks by
	// then.
	message := Message(item.Title, answer)
	if note := s.assistantNote(ctx, item, answer); note != "" {
		message += "\n" + note
	}
	if len(in.Attachments) > 0 {
		refs, err := sessions.StageAttachments(ctx, owner, in.Attachments)
		if err != nil {
			// Nothing was sent, whatever the error is: the card must stay answerable.
			if releaseErr := s.store.ReleaseStandClaim(context.WithoutCancel(ctx), project, id, in.Revision, token); releaseErr != nil {
				slog.Default().Warn("stand: release unsent answer", "project", project, "item", id, "err", releaseErr)
			}
			return domain.StandItem{}, err
		}
		message = withAttachmentReferences(message, refs)
	}
	if err := sessions.SendWithOptions(ctx, owner, message, nil, ports.MessageDeliveryOptions{}); err != nil {
		if notDelivered(err) {
			if releaseErr := s.store.ReleaseStandClaim(context.WithoutCancel(ctx), project, id, in.Revision, token); releaseErr != nil {
				slog.Default().Warn("stand: release unsent answer", "project", project, "item", id, "err", releaseErr)
			}
			return domain.StandItem{}, err
		}
		slog.Default().Warn("stand: answer delivery unconfirmed", "project", project, "item", id, "err", err)
		return item, nil
	}
	if _, err := s.store.AcceptStandClaim(context.WithoutCancel(ctx), project, id, in.Revision, token); err != nil {
		slog.Default().Warn("stand: record sent answer", "project", project, "item", id, "err", err)
		return item, nil
	}
	// Only a sent answer is learned. The card may have been replaced meanwhile:
	// item is still the version that was answered.
	s.learn(item, owner, in.Kind, answer)
	s.tellAssistant(ctx, item)
	item.Unconfirmed = false
	if owner != item.SessionID {
		if err := s.store.SetStandItemOwner(ctx, project, id, in.Revision, owner); err != nil {
			slog.Default().Warn("stand: record answering owner", "project", project, "item", id, "err", err)
		}
		item.SessionID = owner
	}
	return item, nil
}

// assistantNote lets the assistant act on an answer to one of its own cards
// before the chat is told, and returns what really happened.
func (s *Service) assistantNote(ctx context.Context, item domain.StandItem, answer string) string {
	if item.ProjectID != domain.AssistantProjectID {
		return ""
	}
	s.mu.RLock()
	a := s.assistant
	s.mu.RUnlock()
	if a == nil {
		return ""
	}
	return a.AnswerNote(context.WithoutCancel(ctx), item, answer)
}

// tellAssistant lets the assistant act on an answer to one of its own cards. The
// owner's answer is the only thing that can trigger what the card asked for.
func (s *Service) tellAssistant(ctx context.Context, item domain.StandItem) {
	if item.ProjectID != domain.AssistantProjectID {
		return
	}
	s.mu.RLock()
	a := s.assistant
	s.mu.RUnlock()
	if a != nil {
		a.CardAnswered(context.WithoutCancel(ctx), item)
	}
}

// Dismiss removes the version of an item the owner saw. It sends nothing and
// touches no notify-user wait.
func (s *Service) Dismiss(ctx context.Context, project domain.ProjectID, id, revision string) error {
	if revision == "" {
		return apierr.Invalid("STAND_REVISION_REQUIRED", "Say which version of the item is dismissed", nil)
	}
	deleted, err := s.store.DeleteStandItem(ctx, project, id, revision)
	if err == nil && deleted {
		s.observe(func(o Observer) { o.ItemClosed(project, id) })
	}
	if err != nil || deleted {
		return err
	}
	_, found, err := s.store.GetStandItem(ctx, project, id)
	if err != nil {
		return err
	}
	if found {
		return changedItem()
	}
	return apierr.NotFound("STAND_ITEM_NOT_FOUND", "This item is no longer on the Stand")
}

// Keep records that the user still needs the version of an item they saw. The
// time it was written stays. Nothing is sent to the orchestrator.
func (s *Service) Keep(ctx context.Context, project domain.ProjectID, id, revision string) error {
	if revision == "" {
		return apierr.Invalid("STAND_REVISION_REQUIRED", "Say which version of the item is kept", nil)
	}
	touched, err := s.store.TouchStandItem(ctx, project, id, revision, s.now())
	if err != nil || touched {
		return err
	}
	_, found, err := s.store.GetStandItem(ctx, project, id)
	if err != nil {
		return err
	}
	if found {
		return changedItem()
	}
	return apierr.NotFound("STAND_ITEM_NOT_FOUND", "This item is no longer on the Stand")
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
	if item.ProjectID == domain.AssistantProjectID {
		// Only the assistant's running chat can take an answer to its card, never a
		// chat that was stopped or switched off, nor the app itself.
		if id := s.assistantSession(); id != "" {
			if rec, ok, err := s.store.GetSession(ctx, id); err == nil && ok && !rec.IsTerminated {
				return id, nil
			}
		}
		return "", apierr.Conflict("STAND_NO_ORCHESTRATOR", "De assistent staat uit. Zet hem eerst aan; deze kaart blijft open staan.", nil)
	}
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
		if assistant := s.assistantSession(); assistant != "" && rec.ID == assistant {
			filter.ProjectID = domain.AssistantProjectID
		}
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
	// Always named: the assistant's cards stay on the Stand whether or not it runs.
	names[domain.AssistantProjectID] = domain.AssistantDisplayName
	all, err := s.store.ListAllSessions(ctx)
	if err != nil {
		return View{}, fmt.Errorf("stand: list sessions: %w", err)
	}
	items, err := s.listItems(ctx, filter.ProjectID, names, all)
	if err != nil {
		return View{}, err
	}
	auto, err := s.listAuto(ctx, filter.ProjectID, names)
	if err != nil {
		return View{}, err
	}
	return View{Items: items, Auto: auto}, nil
}

// Visible lists the cards the Stand shows the owner, for every project: the same list
// as List without a filter. Whatever reads the Stand to say what waits (the morning
// card, "where was I") uses this, so it never names a card the owner cannot see.
func (s *Service) Visible(ctx context.Context) ([]domain.StandItem, error) {
	view, err := s.List(ctx, ListFilter{})
	if err != nil {
		return nil, err
	}
	out := make([]domain.StandItem, 0, len(view.Items))
	for _, it := range view.Items {
		out = append(out, it.StandItem)
	}
	return out, nil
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
	if assistant := s.assistantSession(); assistant != "" && live[assistant] {
		current[domain.AssistantProjectID] = assistant
	}
	now := s.now()
	out := make([]Item, 0, len(stored))
	for _, item := range stored {
		name, active := names[item.ProjectID]
		if !active || (project != "" && item.ProjectID != project) || expired(item, now) {
			continue
		}
		if !live[item.SessionID] && item.SessionID != systemOwner {
			// Items pass to the project's next orchestrator, which can update or
			// remove them; with none, nobody can act and they are not shown. The
			// assistant's cards are the exception: they stay visible while it is off,
			// stopped or has no chat, so the owner can still read and dismiss them.
			// Answering one needs the assistant to run (see liveOwner).
			owner, ok := current[item.ProjectID]
			switch {
			case ok:
				item.SessionID = owner
			case item.ProjectID == domain.AssistantProjectID:
			default:
				continue
			}
		}
		if item.SourceSessionID != item.SessionID && item.SourceSessionID != "" {
			item.SourceSessionID = s.sourceSession(ctx, item)
		}
		out = append(out, Item{StandItem: item, ProjectName: name})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

// sourceSession says whose chat holds the turn that wrote a card which has since
// changed hands, or empty when none does.
func (s *Service) sourceSession(ctx context.Context, item domain.StandItem) domain.SessionID {
	if item.SourceTurnID == "" {
		return ""
	}
	holder, err := s.store.SessionHoldingConversationTurn(ctx, item.SourceTurnID)
	if err != nil {
		slog.Default().Warn("stand: find the chat that explains an item", "project", item.ProjectID, "item", item.ID, "err", err)
		return ""
	}
	return holder
}

func (s *Service) orchestrator(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return domain.SessionRecord{}, fmt.Errorf("stand: read session %s: %w", id, err)
	}
	if !ok {
		return domain.SessionRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if assistant := s.assistantSession(); assistant != "" && rec.ID == assistant {
		if rec.IsTerminated {
			return domain.SessionRecord{}, apierr.Conflict("SESSION_TERMINATED", "The assistant session has ended", nil)
		}
		rec.ProjectID = domain.AssistantProjectID
		return rec, nil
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

// expired hides an answered item after a while.
func expired(item domain.StandItem, now time.Time) bool {
	return item.Answered() && now.Sub(item.AnsweredAt) >= AnsweredFor
}

// sameContent compares what the owner is asked. Category and Due only say where
// the item is filed, so they are not part of it.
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
		ID: in.ID, Group: in.Group, Confirm: in.Confirm, Category: in.Category, Due: strings.TrimSpace(in.Due),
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
	if item.Category != "" && !item.Category.Valid() {
		return item, apierr.Invalid("STAND_CATEGORY_INVALID", "The category must be decide, test, do, later or info", nil)
	}
	if item.Group != domain.StandGroupYou && (item.Category != "" || item.Due != "") {
		return item, apierr.Invalid("STAND_CATEGORY_NEEDS_YOU", `A category and a due date belong to an item of group "you"`, nil)
	}
	if item.Due != "" {
		if _, err := time.Parse(time.DateOnly, item.Due); err != nil {
			return item, apierr.Invalid("STAND_DUE_INVALID", "The due date must be a date written as YYYY-MM-DD", nil)
		}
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
		if text == "" && len(in.Attachments) > 0 {
			return attachmentsOnlyAnswer, nil
		}
		if text == "" {
			return "", apierr.Invalid("STAND_ANSWER_REQUIRED", "Write an answer first", nil)
		}
		// No length cap: the user's own words go to the orchestrator whole.
		return text, nil
	default:
		return "", apierr.Invalid("STAND_ANSWER_KIND_INVALID", `The answer kind must be "option", "done" or "text"`, nil)
	}
}
