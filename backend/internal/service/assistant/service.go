// Package assistant is the owner's personal assistant: one lasting chat per
// installation that reads what AO already knows, prepares work and reminds at
// the right moment. The assistant prepares, the owner decides.
//
// It reuses what exists: the chat is a standalone session, its cards are Stand
// cards (under domain.AssistantProjectID), a task for a project goes to that
// project's orchestrator as an ordinary message. This package adds the rules
// that hold in code: what a card answer can trigger, when the model may run, and
// what the assistant's session may do without asking.
package assistant

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	standsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
)

// Limits of what the assistant writes. Short on purpose: every line is read on a
// phone, and a long text is more likely to carry something it should not.
const (
	maxTitle  = 120
	maxDetail = 600
	maxTask   = 1500
	maxNote   = 240
	maxNotes  = 60
	maxMemory = 400
)

// NearLimitPercent is the plan usage above which only urgent runs go ahead.
const NearLimitPercent = 85

// Store is the persistence the service needs. *store.Store satisfies it.
type Store interface {
	GetAssistantSettings(ctx context.Context) (domain.AssistantSettings, error)
	SaveAssistantSettings(ctx context.Context, in domain.AssistantSettings) error
	ListAssistantNotes(ctx context.Context) ([]domain.AssistantNote, error)
	AddAssistantNote(ctx context.Context, n domain.AssistantNote) error
	UpdateAssistantNote(ctx context.Context, id, text string) (bool, error)
	DeleteAssistantNote(ctx context.Context, id string) (bool, error)
	ClearAssistantNotes(ctx context.Context) error
	UpsertAssistantHandoff(ctx context.Context, h domain.AssistantHandoff) error
	GetAssistantHandoff(ctx context.Context, cardID string) (domain.AssistantHandoff, bool, error)
	ClaimAssistantHandoff(ctx context.Context, cardID, revision string, at time.Time) (bool, error)
	ReleaseAssistantHandoff(ctx context.Context, cardID, revision string) error
	DeleteAssistantHandoff(ctx context.Context, cardID string) error
	AddAssistantRun(ctx context.Context, day, reason string) error
	AssistantRuns(ctx context.Context, day string) (map[string]int, error)
	ClaimAssistantCapture(ctx context.Context, id, source string, at time.Time) (bool, error)
	MarkAssistantCaptureDelivered(ctx context.Context, id string, at time.Time) error

	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
	ListProjects(ctx context.Context) ([]domain.ProjectRecord, error)
}

// Sessions starts the assistant's chat and delivers messages. *sessionsvc.Service
// satisfies it.
type Sessions interface {
	Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error)
	Kill(ctx context.Context, id domain.SessionID) (bool, error)
	SendWithOptions(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment, options ports.MessageDeliveryOptions) error
	StageAttachments(ctx context.Context, id domain.SessionID, attachments []ports.SpawnAttachment) ([]string, error)
}

// Restorer is what a Sessions that can relaunch an ended chat also offers. The
// assistant uses it to continue the same conversation when it is switched on again.
type Restorer interface {
	RestoreChat(ctx context.Context, id domain.SessionID) error
}

// Stand is the Stand the assistant reads and writes cards on. *standsvc.Service
// satisfies it.
type Stand interface {
	List(ctx context.Context, filter standsvc.ListFilter) (standsvc.View, error)
	Set(ctx context.Context, sessionID domain.SessionID, in standsvc.SetInput) (domain.StandItem, standsvc.SetOutcome, error)
	Remove(ctx context.Context, sessionID domain.SessionID, id string) (bool, error)
	// SetNotice puts a plain notice on the assistant's place on the Stand with no
	// session as its owner: it works while the assistant is off or stopped.
	SetNotice(ctx context.Context, in standsvc.SetInput) (domain.StandItem, error)
}

// Decisions lists what AO learned from the owner's earlier answers.
type Decisions interface {
	Lines() []string
}

// Limits says whether the plan's usage limit is nearly reached.
type Limits interface {
	NearLimit(ctx context.Context) bool
}

// Deps configures a Service.
type Deps struct {
	Store     Store
	Sessions  Sessions
	Stand     Stand
	Decisions Decisions
	Limits    Limits
	Clock     func() time.Time
	Logf      func(format string, args ...any)
}

// Service is the personal assistant.
type Service struct {
	store     Store
	sessions  Sessions
	stand     Stand
	decisions Decisions
	limits    Limits
	clock     func() time.Time
	logf      func(format string, args ...any)

	// mu guards the settings read-change-write (turning on or off, shutting down).
	// It is never held while the chat starts or while anything calls out.
	mu sync.Mutex
	// bindMu guards the late-bound services above (sessions, stand, decisions),
	// which the daemon sets after this service exists. Hooks the chat start runs
	// read them, so nothing holds it longer than one read or write.
	bindMu sync.RWMutex
	// startMu only keeps two callers from starting two chats at once.
	startMu sync.Mutex
	// wakeMu makes "is there room under the daily cap" and "count this run" one step.
	wakeMu sync.Mutex
	// handoffMu makes "card set, handoff stored" and "answer delivered" one step each.
	handoffMu sync.Mutex
	// captureMu guards captureLocks: one lock per capture id that is being delivered.
	captureMu    sync.Mutex
	captureLocks map[string]*captureLock
	// failedHandoffs remembers tasks that could not be delivered until the card is
	// reopened, keyed by card and version.
	failedHandoffs map[string]string
	session        atomic.Value
	// verified is the chat whose tools and servers passed the start check. Until
	// then (and again after any new report that fails) every tool call is refused.
	verified atomic.Value
}

// New constructs the service.
func New(d Deps) *Service {
	s := &Service{store: d.Store, sessions: d.Sessions, stand: d.Stand, decisions: d.Decisions, limits: d.Limits, clock: d.Clock, logf: d.Logf}
	if s.clock == nil {
		s.clock = time.Now
	}
	if s.logf == nil {
		s.logf = func(string, ...any) {}
	}
	s.session.Store(domain.SessionID(""))
	s.verified.Store(domain.SessionID(""))
	return s
}

// Bind sets the session and Stand services, which are built after this one.
func (s *Service) Bind(sessions Sessions, stand Stand) {
	s.bindMu.Lock()
	defer s.bindMu.Unlock()
	s.sessions, s.stand = sessions, stand
}

func (s *Service) sessionsSvc() Sessions {
	s.bindMu.RLock()
	defer s.bindMu.RUnlock()
	return s.sessions
}

func (s *Service) standSvc() Stand {
	s.bindMu.RLock()
	defer s.bindMu.RUnlock()
	return s.stand
}

func (s *Service) decisionsSvc() Decisions {
	s.bindMu.RLock()
	defer s.bindMu.RUnlock()
	return s.decisions
}

// Load reads the stored chat id once at startup, so the Stand and the hooks
// know it without a database read.
func (s *Service) Load(ctx context.Context) error {
	st, err := s.store.GetAssistantSettings(ctx)
	if err != nil {
		return err
	}
	s.session.Store(st.SessionID)
	return nil
}

// SessionID is the assistant's chat, empty while it has none. It is the only
// identity that may put cards on the Stand, remember things or read the context.
func (s *Service) SessionID() domain.SessionID {
	id, _ := s.session.Load().(domain.SessionID)
	return id
}

func (s *Service) now() time.Time { return s.clock() }

// localDay is the day the daily cap counts in: the owner's local calendar day.
func (s *Service) localDay() string { return s.now().In(time.Local).Format("2006-01-02") }

// requireAssistant checks that the caller is the assistant's own live chat.
func (s *Service) requireAssistant(ctx context.Context, caller domain.SessionID) error {
	id := s.SessionID()
	if id == "" || caller != id {
		return apierr.Invalid("NOT_THE_ASSISTANT", "Only the assistant's own chat can do this", nil)
	}
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !ok || rec.IsTerminated {
		return apierr.Conflict("SESSION_TERMINATED", "The assistant's chat has ended", nil)
	}
	// Nothing works until the session has reported its tools and they passed:
	// a session that never reports stays refused.
	if v, _ := s.verified.Load().(domain.SessionID); v != id {
		return apierr.Conflict("ASSISTANT_NOT_CHECKED", "The assistant's tools have not been checked yet", nil)
	}
	st, err := s.store.GetAssistantSettings(ctx)
	if err != nil {
		return err
	}
	if !st.Enabled {
		return apierr.Conflict("ASSISTANT_OFF", "The assistant is turned off", nil)
	}
	return nil
}

// UpdateInput changes the settings. A nil field is left as it is.
type UpdateInput struct {
	Enabled      *bool
	MemoryFolder *string
	Model        *string
	Effort       *string
	DailyRunCap  *int
}

// Overview is what the owner sees in Settings: the switch, the settings, the
// use today and what the assistant remembers.
type Overview struct {
	Settings domain.AssistantSettings
	Running  bool
	Use      Use
	Notes    []domain.AssistantNote
}

// Use is the model use of the day.
type Use struct {
	Day string
	// Automatic runs are the ones started by an event or the schedule; they count
	// against the cap. Owner runs are the owner's own messages, which never do.
	Automatic int
	Owner     int
	Cap       int
	// NearLimit says the plan's limit is nearly reached: only urgent runs go on.
	NearLimit bool
}

// Overview reads the current state.
func (s *Service) Overview(ctx context.Context) (Overview, error) {
	st, err := s.store.GetAssistantSettings(ctx)
	if err != nil {
		return Overview{}, err
	}
	notes, err := s.store.ListAssistantNotes(ctx)
	if err != nil {
		return Overview{}, err
	}
	use, err := s.use(ctx, st)
	if err != nil {
		return Overview{}, err
	}
	running := false
	if st.SessionID != "" {
		// Running means it can take a message: a chat whose start failed does not.
		if rec, ok, err := s.store.GetSession(ctx, st.SessionID); err == nil && ok && !rec.IsTerminated &&
			rec.ProvisionState.WithDefault() != domain.SessionProvisionFailed {
			running = true
		}
	}
	return Overview{Settings: st, Running: running, Use: use, Notes: notes}, nil
}

func (s *Service) use(ctx context.Context, st domain.AssistantSettings) (Use, error) {
	day := s.localDay()
	runs, err := s.store.AssistantRuns(ctx, day)
	if err != nil {
		return Use{}, err
	}
	u := Use{Day: day, Cap: st.DailyRunCap}
	for reason, n := range runs {
		if reason == ReasonOwner {
			u.Owner += n
		} else {
			u.Automatic += n
		}
	}
	u.NearLimit = s.limits != nil && s.limits.NearLimit(ctx)
	return u, nil
}

// Update changes the settings. Turning it on starts the chat; turning it off
// stops every run and every card write at once (the chat itself stays, idle).
func (s *Service) Update(ctx context.Context, in UpdateInput) (Overview, error) {
	if in.MemoryFolder != nil {
		// Checked before any lock is taken: a slow network folder must not hold up the settings.
		if err := checkMemoryFolder(strings.TrimSpace(*in.MemoryFolder)); err != nil {
			return Overview{}, err
		}
	}
	s.mu.Lock()
	st, err := s.store.GetAssistantSettings(ctx)
	if err != nil {
		s.mu.Unlock()
		return Overview{}, err
	}
	if in.MemoryFolder != nil {
		folder := strings.TrimSpace(*in.MemoryFolder)
		if len(folder) > 500 || strings.ContainsAny(folder, "\x00\r\n") {
			s.mu.Unlock()
			return Overview{}, apierr.Invalid("ASSISTANT_MEMORY_FOLDER_INVALID", "That folder name cannot be used", nil)
		}
		st.MemoryFolder = folder
	}
	if in.Model != nil {
		model := strings.TrimSpace(*in.Model)
		if model == "" {
			model = domain.DefaultAssistantModel
		}
		if len(model) > 80 || strings.ContainsAny(model, " \x00\r\n") {
			s.mu.Unlock()
			return Overview{}, apierr.Invalid("ASSISTANT_MODEL_INVALID", "That model name cannot be used", nil)
		}
		st.Model = model
	}
	if in.Effort != nil {
		effort := strings.TrimSpace(*in.Effort)
		if len(effort) > 20 || strings.ContainsAny(effort, " \x00\r\n") {
			s.mu.Unlock()
			return Overview{}, apierr.Invalid("ASSISTANT_EFFORT_INVALID", "That effort level cannot be used", nil)
		}
		st.Effort = effort
	}
	if in.DailyRunCap != nil {
		if *in.DailyRunCap < 0 || *in.DailyRunCap > domain.MaxAssistantDailyRunCap {
			s.mu.Unlock()
			return Overview{}, apierr.Invalid("ASSISTANT_CAP_INVALID",
				fmt.Sprintf("The daily cap is between 0 and %d", domain.MaxAssistantDailyRunCap), nil)
		}
		st.DailyRunCap = *in.DailyRunCap
	}
	if in.Enabled != nil {
		st.Enabled = *in.Enabled
	}
	st.UpdatedAt = s.now()
	if err := s.store.SaveAssistantSettings(ctx, st); err != nil {
		s.mu.Unlock()
		return Overview{}, err
	}
	s.mu.Unlock()
	if st.Enabled {
		if _, err := s.EnsureSession(ctx); err != nil {
			return Overview{}, err
		}
	} else if in.Enabled != nil {
		// Off stops everything at once: the chat ends and no wake gets through
		// (Wake refuses while off). What it remembers stays.
		s.verified.Store(domain.SessionID(""))
		if id := s.SessionID(); id != "" && s.sessionsSvc() != nil {
			if rec, ok, err := s.store.GetSession(ctx, id); err == nil && ok && !rec.IsTerminated {
				if _, err := s.sessionsSvc().Kill(ctx, id); err != nil {
					return Overview{}, err
				}
			}
		}
	}
	return s.Overview(ctx)
}

// Reason names why the model runs. Only plain code sets one: an event, the
// schedule, or the owner.
const (
	ReasonOwner = "owner"
)

// Forget clears everything the assistant remembers, the owner's one-step reset.
func (s *Service) Forget(ctx context.Context) error { return s.store.ClearAssistantNotes(ctx) }

// Remember adds one line to what the assistant remembers. Only the assistant's
// own chat calls it.
func (s *Service) Remember(ctx context.Context, caller domain.SessionID, text, source string) (domain.AssistantNote, error) {
	if err := s.requireAssistant(ctx, caller); err != nil {
		return domain.AssistantNote{}, err
	}
	text = oneLine(text, maxNote)
	if text == "" {
		return domain.AssistantNote{}, apierr.Invalid("NOTE_REQUIRED", "Say what to remember", nil)
	}
	notes, err := s.store.ListAssistantNotes(ctx)
	if err != nil {
		return domain.AssistantNote{}, err
	}
	if len(notes) >= maxNotes {
		return domain.AssistantNote{}, apierr.Conflict("NOTES_FULL",
			fmt.Sprintf("%d lines are remembered already; forget one first", maxNotes), nil)
	}
	n := domain.AssistantNote{ID: uuid.NewString(), Text: text, Source: oneLine(source, 60), CreatedAt: s.now().UTC()}
	if err := s.store.AddAssistantNote(ctx, n); err != nil {
		return domain.AssistantNote{}, err
	}
	return n, nil
}

// CorrectNote lets the owner fix a remembered line.
func (s *Service) CorrectNote(ctx context.Context, id, text string) error {
	text = oneLine(text, maxNote)
	if text == "" {
		return apierr.Invalid("NOTE_REQUIRED", "A remembered line cannot be empty; delete it instead", nil)
	}
	ok, err := s.store.UpdateAssistantNote(ctx, id, text)
	if err != nil {
		return err
	}
	if !ok {
		return apierr.NotFound("NOTE_NOT_FOUND", "Unknown remembered line")
	}
	return nil
}

// ForgetNote deletes one remembered line.
func (s *Service) ForgetNote(ctx context.Context, id string) error {
	ok, err := s.store.DeleteAssistantNote(ctx, id)
	if err != nil {
		return err
	}
	if !ok {
		return apierr.NotFound("NOTE_NOT_FOUND", "Unknown remembered line")
	}
	return nil
}

// oneLine collapses whitespace and cuts to limit runes.
func oneLine(text string, limit int) string {
	text = strings.Join(strings.Fields(text), " ")
	r := []rune(text)
	if len(r) > limit {
		return string(r[:limit-1]) + "…"
	}
	return text
}

// multiLine keeps line breaks, trims each line and cuts to limit runes.
func multiLine(text string, limit int) string {
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	for i, l := range lines {
		lines[i] = strings.TrimRight(l, " \t")
	}
	text = strings.TrimSpace(strings.Join(lines, "\n"))
	r := []rune(text)
	if len(r) > limit {
		return string(r[:limit-1]) + "…"
	}
	return text
}

var _ standsvc.Assistant = (*Service)(nil)

// SetDecisions binds what Autopilot learned, which is built later than this service.
func (s *Service) SetDecisions(d Decisions) {
	s.bindMu.Lock()
	defer s.bindMu.Unlock()
	s.decisions = d
}

// checkMemoryFolder refuses a folder the assistant could not read, with a clear
// text the owner sees when they pick it. A folder that is, or lies below, a link
// (a junction, a OneDrive folder) is fine as long as the system can open it. An
// empty name means "no memory folder".
func checkMemoryFolder(folder string) error {
	if folder == "" || len(folder) > 500 || strings.ContainsAny(folder, "\x00\r\n") {
		return nil // the length and character rules have their own message
	}
	resolved, err := realPath(folder)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return apierr.Invalid("ASSISTANT_MEMORY_FOLDER_MISSING", "Die map bestaat niet. Kies een map die er al is.", nil)
		}
		return apierr.Invalid("ASSISTANT_MEMORY_FOLDER_UNREADABLE", "Die map kan ik niet openen. Kies een andere map.", nil)
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.IsDir() {
		return apierr.Invalid("ASSISTANT_MEMORY_FOLDER_NOT_A_FOLDER", "Dit is geen map. Kies een map.", nil)
	}
	dir, err := os.Open(resolved)
	if err != nil {
		return apierr.Invalid("ASSISTANT_MEMORY_FOLDER_UNREADABLE", "Die map kan ik niet lezen. Kies een andere map.", nil)
	}
	defer func() { _ = dir.Close() }()
	if _, err := dir.Readdirnames(1); err != nil && !errors.Is(err, io.EOF) {
		return apierr.Invalid("ASSISTANT_MEMORY_FOLDER_UNREADABLE", "Die map kan ik niet lezen. Kies een andere map.", nil)
	}
	return nil
}

// ReasonMailUnderstand names the short no-tools runs that read mail.
const ReasonMailUnderstand = "mail-understand"

// Admit is the run gate for a short background run that is not a message of the
// owner: the assistant must be on and started, the daily cap of automatic runs must
// have room, the plan limit must not be near, and this kind of run has its own
// per-day limit inside the cap. It counts the run when it says yes.
func (s *Service) Admit(ctx context.Context, perDay int) (bool, error) {
	st, err := s.store.GetAssistantSettings(ctx)
	if err != nil || !st.Enabled || st.SessionID == "" {
		return false, err
	}
	s.wakeMu.Lock()
	defer s.wakeMu.Unlock()
	use, err := s.use(ctx, st)
	if err != nil {
		return false, err
	}
	if use.Automatic >= st.DailyRunCap || use.NearLimit {
		return false, nil
	}
	runs, err := s.store.AssistantRuns(ctx, use.Day)
	if err != nil {
		return false, err
	}
	if runs[ReasonMailUnderstand] >= perDay {
		return false, nil
	}
	if err := s.store.AddAssistantRun(ctx, use.Day, ReasonMailUnderstand); err != nil {
		return false, err
	}
	return true, nil
}
