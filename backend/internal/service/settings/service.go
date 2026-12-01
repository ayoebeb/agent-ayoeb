// Package settings owns AO's daemon-side user preferences.
//
// It exists so every spawn surface — desktop, mobile, `ao spawn`, headless —
// resolves one value. A renderer-held preference would look correct in Settings
// while disagreeing with the CLI, which is worse than having no control.
package settings

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"time"
	"unicode"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Store is the durable preference surface.
type Store interface {
	GetAppSettings(ctx context.Context) (Snapshot, error)
	SetDefaultSessionMode(ctx context.Context, mode domain.SessionMode, now time.Time) error
	SetHarnessDefault(ctx context.Context, agent domain.AgentHarness, value domain.HarnessDefault, now time.Time) error
	SetVersionRefresh(ctx context.Context, enabled bool, now time.Time) error
	SetComputerUse(ctx context.Context, enabled bool, now time.Time) error
	SetSessionRetentionDays(ctx context.Context, days int, now time.Time) error
	SetStorageLimits(ctx context.Context, goCacheLimitGB int, goCacheAutoClean bool, minFreeDiskGB int, sessionTempAutoClean, daemonLogRotation bool, now time.Time) error
	SetUsageLimitAutoResume(ctx context.Context, enabled bool, maxConcurrent int, now time.Time) error
	SetOrchestratorWaiting(ctx context.Context, enabled bool, renotifyMinutes int, now time.Time) error
}

// Snapshot is the current preference set.
type Snapshot struct {
	HarnessDefaults        map[string]domain.HarnessDefault
	DefaultSessionMode     domain.SessionMode
	ChatHibernationEnabled bool
	// VersionRefresh moves idle open sessions to a harness release installed
	// while they ran (Settings, General). On by default.
	VersionRefresh bool
	// ComputerUse gives new chat sessions the computer-use tools and their
	// standing instruction (Settings, Computer use agents). Off by default.
	ComputerUse bool
	// SessionRetentionDays is how long an archived session whose worktree is
	// released is kept before the daemon deletes it (Settings, General). 0, the
	// default, keeps it.
	SessionRetentionDays int
	// OrchestratorWaitingEnabled is whether AO gives the user a distinct,
	// hard-to-miss notification when a project's orchestrator is waiting for them
	// (Settings, General). On by default.
	OrchestratorWaitingEnabled bool
	// OrchestratorWaitingRenotifyMinutes is how long such a question stays
	// unanswered before it is announced a second time. 0 turns the reminder off;
	// the default is 10.
	OrchestratorWaitingRenotifyMinutes int
	// UsageLimitAutoResume continues a session that stopped on a usage limit
	// once the window resets (Settings, General). On by default.
	UsageLimitAutoResume bool
	// UsageLimitMaxResumes is how many of those continued turns may run at once,
	// so they do not all spend the next window together. 3 by default.
	UsageLimitMaxResumes int
	// GoCacheLimitGB is the size above which the shared Go build cache is due
	// for clearing (Settings, General, Storage). 10 by default; 0 is off.
	GoCacheLimitGB int
	// GoCacheAutoClean runs `go clean -cache` above the limit. Off by default:
	// the daemon then only logs what it would do.
	GoCacheAutoClean bool
	// MinFreeDiskGB refuses new worktrees below this much free space. 15 by
	// default; 0 is off.
	MinFreeDiskGB int
	// SessionTempAutoClean removes the temp folder of a finished session. Off by
	// default: it then only logs what it would remove.
	SessionTempAutoClean bool
	// DaemonLogRotation lets the desktop app rotate daemon.log. Off by default:
	// rotation drops old lines, so it then only notes what it would drop.
	DaemonLogRotation bool
	UpdatedAt         time.Time
}

// Offering reports which AO offerings this daemon exposes to clients. It is
// resolved once at boot from daemon config: offering gates are a deployment
// decision, not a user preference, so they ride alongside the preferences the
// settings endpoint serves rather than living in the durable store.
type Offering struct {
	// Client is the deployment's client identity (AO_CLIENT); empty when unset.
	Client string
	// LocalEnabled reports whether the local offering is available.
	LocalEnabled bool
	// CloudOffering reports whether the cloud offering is available
	// (AO_CLOUD_OFFERING, on unless switched off).
	CloudOffering bool
	// CloudControlPlaneURL is the cloud control plane base URL; empty when
	// no control plane is configured.
	CloudControlPlaneURL string
	// TrackerIntakeEnabled reports the AO_TRACKER_INTAKE gate. Clients need it
	// to avoid offering a per-project intake control the daemon will ignore.
	TrackerIntakeEnabled bool
}

// OfferingFromConfig derives the offering gates from daemon config.
func OfferingFromConfig(cfg config.Config) Offering {
	return Offering{
		Client:               cfg.Client,
		LocalEnabled:         cfg.LocalOffering,
		CloudOffering:        cfg.CloudOffering,
		CloudControlPlaneURL: cfg.CloudControlPlaneURL,
		TrackerIntakeEnabled: cfg.TrackerIntake,
	}
}

// CloudEnabled resolves the effective cloud gate: on for everyone whenever the
// offering is available and a control plane is configured. A missing
// control-plane URL fails closed instead of surfacing broken cloud UI.
func (o Offering) CloudEnabled() bool {
	return o.CloudOffering && o.CloudControlPlaneURL != ""
}

// ChatCapability reports which harnesses can run in chat mode, so the UI can warn
// that choosing chat narrows the agents available rather than letting the user
// discover it at spawn time.
type ChatCapability interface {
	SupportsChat(harness domain.AgentHarness) bool
}

// Service reads and writes preferences.
type Service struct {
	store           Store
	chat            ChatCapability
	offering        Offering
	now             func() time.Time
	chatHibernation atomic.Bool
	// versionRefresh caches the durable toggle: 0 unread, 1 on, 2 off.
	versionRefresh atomic.Int32
	// cuaInstalled reports whether Cua Driver is installed; nil skips the check.
	cuaInstalled atomic.Pointer[func(context.Context) (bool, error)]
}

// errCuaDriverMissing refuses turning computer use on without Cua Driver.
var errCuaDriverMissing = apierr.Conflict("COMPUTER_USE_NOT_INSTALLED", "Install Cua Driver in Settings > Computer use agents before letting agents use this computer.", nil)

// SetCuaDriverInstalled supplies the check SetComputerUse runs before turning
// computer use on.
func (s *Service) SetCuaDriverInstalled(installed func(context.Context) (bool, error)) {
	s.cuaInstalled.Store(&installed)
}

// New builds the service.
func New(store Store, chat ChatCapability, offering Offering, now func() time.Time) *Service {
	if now == nil {
		now = func() time.Time { return time.Now().UTC() }
	}
	return &Service{store: store, chat: chat, offering: offering, now: now}
}

// Offering reports the boot-resolved offering gates.
func (s *Service) Offering() Offering {
	return s.offering
}

// Get returns the current preferences.
func (s *Service) Get(ctx context.Context) (Snapshot, error) {
	snapshot, err := s.store.GetAppSettings(ctx)
	snapshot.ChatHibernationEnabled = s.chatHibernation.Load()
	if err == nil {
		s.cacheVersionRefresh(snapshot.VersionRefresh)
	}
	return snapshot, err
}

func (s *Service) cacheVersionRefresh(enabled bool) {
	if enabled {
		s.versionRefresh.Store(1)
	} else {
		s.versionRefresh.Store(2)
	}
}

// VersionRefreshEnabled reports the user's "move open sessions to new
// versions" toggle. It reads the store once and then serves the cached value;
// an unreadable store counts as off until a read succeeds.
func (s *Service) VersionRefreshEnabled(ctx context.Context) bool {
	switch s.versionRefresh.Load() {
	case 1:
		return true
	case 2:
		return false
	}
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return false
	}
	s.cacheVersionRefresh(snapshot.VersionRefresh)
	return snapshot.VersionRefresh
}

// SetVersionRefresh changes whether idle open sessions move to new harness releases.
func (s *Service) SetVersionRefresh(ctx context.Context, enabled bool) (Snapshot, error) {
	if err := s.store.SetVersionRefresh(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	s.cacheVersionRefresh(enabled)
	return s.Get(ctx)
}

// ComputerUseEnabled reports the user's "Let agents use this computer"
// toggle. It is read once per session spawn, so it goes to the store each
// time; an unreadable store counts as off.
func (s *Service) ComputerUseEnabled(ctx context.Context) bool {
	snapshot, err := s.store.GetAppSettings(ctx)
	return err == nil && snapshot.ComputerUse
}

// SetComputerUse changes whether new chat sessions get the computer-use tools.
// Turning it on needs Cua Driver installed; turning it off always works.
func (s *Service) SetComputerUse(ctx context.Context, enabled bool) (Snapshot, error) {
	if installed := s.cuaInstalled.Load(); enabled && installed != nil {
		ok, err := (*installed)(ctx)
		if err != nil {
			return Snapshot{}, err
		}
		if !ok {
			return Snapshot{}, errCuaDriverMissing
		}
	}
	if err := s.store.SetComputerUse(ctx, enabled, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// DefaultSessionMode resolves the default for a spawn that named no mode. A read
// failure falls back to the compatibility default rather than failing the spawn:
// an unreadable preference should not stop work.
func (s *Service) DefaultSessionMode(ctx context.Context) domain.SessionMode {
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return domain.DefaultSessionMode
	}
	return domain.NormalizeSessionMode(snapshot.DefaultSessionMode)
}

// SetDefaultSessionMode changes the default for sessions created afterwards.
//
// It deliberately does not touch existing sessions or their controllers. This
// is a preference for future sessions, not an implicit migration of the present.
func (s *Service) SetDefaultSessionMode(ctx context.Context, mode domain.SessionMode) (Snapshot, error) {
	if !mode.Valid() {
		return Snapshot{}, fmt.Errorf("%w: %q", ports.ErrChatUnsupported, mode)
	}
	if err := s.store.SetDefaultSessionMode(ctx, mode, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// maxSessionRetentionDays bounds the retention setting to ten years.
const maxSessionRetentionDays = 3650

// SetSessionRetentionDays sets how long archived sessions are kept; 0 keeps
// them. The daemon's next cleanup pass applies it.
func (s *Service) SetSessionRetentionDays(ctx context.Context, days int) (Snapshot, error) {
	if days < 0 || days > maxSessionRetentionDays {
		return Snapshot{}, apierr.Invalid("SESSION_RETENTION_INVALID", fmt.Sprintf("days must be between 0 and %d", maxSessionRetentionDays), nil)
	}
	if err := s.store.SetSessionRetentionDays(ctx, days, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// maxStorageLimitGB bounds both disk limits.
const maxStorageLimitGB = 10000

// SetStorageLimits sets the Go build cache limit, whether it is cleared above
// it, and the free space new worktrees need.
func (s *Service) SetStorageLimits(ctx context.Context, goCacheLimitGB int, goCacheAutoClean bool, minFreeDiskGB int, sessionTempAutoClean, daemonLogRotation bool) (Snapshot, error) {
	if goCacheLimitGB < 0 || goCacheLimitGB > maxStorageLimitGB || minFreeDiskGB < 0 || minFreeDiskGB > maxStorageLimitGB {
		return Snapshot{}, apierr.Invalid("STORAGE_LIMITS_INVALID", fmt.Sprintf("limits must be between 0 and %d GB", maxStorageLimitGB), nil)
	}
	if err := s.store.SetStorageLimits(ctx, goCacheLimitGB, goCacheAutoClean, minFreeDiskGB, sessionTempAutoClean, daemonLogRotation, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// Bounds of the concurrent usage-limit resumes setting.
const (
	minUsageLimitMaxResumes = 1
	maxUsageLimitMaxResumes = 10
)

// SetUsageLimitAutoResume sets whether sessions stopped on a usage limit are
// continued once it resets, and how many continued turns may run at once.
func (s *Service) SetUsageLimitAutoResume(ctx context.Context, enabled bool, maxConcurrent int) (Snapshot, error) {
	if maxConcurrent < minUsageLimitMaxResumes || maxConcurrent > maxUsageLimitMaxResumes {
		return Snapshot{}, apierr.Invalid("USAGE_LIMIT_RESUME_INVALID", fmt.Sprintf("maxConcurrent must be between %d and %d", minUsageLimitMaxResumes, maxUsageLimitMaxResumes), nil)
	}
	if err := s.store.SetUsageLimitAutoResume(ctx, enabled, maxConcurrent, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// maxOrchestratorWaitingRenotifyMinutes bounds the reminder delay to a day.
const maxOrchestratorWaitingRenotifyMinutes = 24 * 60

// OrchestratorWaiting reports whether the orchestrator-waiting notification is
// on and how long a question stays unanswered before it is announced again
// (0: never). It is read each time a wait is declared and on every reminder
// tick, so a change in Settings applies to the next one. An unreadable store is
// an error: the caller decides, rather than this guessing "off" and silencing
// the user's most important link.
func (s *Service) OrchestratorWaiting(ctx context.Context) (bool, time.Duration, error) {
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return false, 0, err
	}
	return snapshot.OrchestratorWaitingEnabled,
		time.Duration(snapshot.OrchestratorWaitingRenotifyMinutes) * time.Minute, nil
}

// SetOrchestratorWaiting sets whether the orchestrator-waiting notification is
// on and the minutes before its one reminder (0 turns the reminder off).
func (s *Service) SetOrchestratorWaiting(ctx context.Context, enabled bool, renotifyMinutes int) (Snapshot, error) {
	if renotifyMinutes < 0 || renotifyMinutes > maxOrchestratorWaitingRenotifyMinutes {
		return Snapshot{}, apierr.Invalid(
			"ORCHESTRATOR_WAITING_RENOTIFY_INVALID",
			fmt.Sprintf("renotifyMinutes must be between 0 and %d", maxOrchestratorWaitingRenotifyMinutes), nil,
		)
	}
	if err := s.store.SetOrchestratorWaiting(ctx, enabled, renotifyMinutes, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}

// UsageLimitResume reports the usage-limit resume preference for the watcher.
func (s *Service) UsageLimitResume(ctx context.Context) (bool, int, error) {
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return false, 0, err
	}
	return snapshot.UsageLimitAutoResume, snapshot.UsageLimitMaxResumes, nil
}

// ChatHibernationEnabled is false on every daemon boot until Developer Mode
// enables it through the settings route.
func (s *Service) ChatHibernationEnabled() bool { return s.chatHibernation.Load() }

// SetChatHibernationEnabled changes the in-memory hibernation gate.
func (s *Service) SetChatHibernationEnabled(ctx context.Context, enabled bool) (Snapshot, error) {
	if !enabled {
		// Disabling must take effect even if reading the response later fails.
		s.chatHibernation.Store(false)
	}
	snapshot, err := s.store.GetAppSettings(ctx)
	if err != nil {
		return Snapshot{}, err
	}
	if enabled {
		s.chatHibernation.Store(true)
	}
	snapshot.ChatHibernationEnabled = enabled
	return snapshot, nil
}

// ChatHarnesses lists the harnesses that can run in chat mode today.
func (s *Service) ChatHarnesses(candidates []domain.AgentHarness) []domain.AgentHarness {
	if s.chat == nil {
		return nil
	}
	var out []domain.AgentHarness
	for _, harness := range candidates {
		if s.chat.SupportsChat(harness) {
			out = append(out, harness)
		}
	}
	return out
}

// maxDisabledModels bounds the picker denylist; the largest catalog (OpenCode
// via models.dev) lists under 9,000 models.
const maxDisabledModels = 20000

// normalizeDisabledModels trims and de-duplicates ids, keeping the given order.
func normalizeDisabledModels(ids []string) ([]string, bool) {
	if len(ids) > maxDisabledModels {
		return nil, false
	}
	out := make([]string, 0, len(ids))
	seen := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || len(id) > 256 || strings.ContainsFunc(id, unicode.IsControl) {
			return nil, false
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	if len(out) == 0 {
		return nil, true
	}
	return out, true
}

// ErrInvalidHarnessDefault marks invalid preference input at the API boundary.
var ErrInvalidHarnessDefault = errors.New("invalid harness default")

// ErrUnknownHarness marks a preference for a harness AO does not know.
var ErrUnknownHarness = errors.New("unknown harness")

// SetHarnessDefault replaces the selected harness's picker preference. The
// store writes only that harness's entry, so concurrent saves for other
// harnesses are kept.
func (s *Service) SetHarnessDefault(ctx context.Context, agent domain.AgentHarness, value domain.HarnessDefault) (Snapshot, error) {
	if !slices.Contains(domain.AllHarnesses, agent) {
		return Snapshot{}, fmt.Errorf("%w %q", ErrUnknownHarness, agent)
	}
	disabled, ok := normalizeDisabledModels(value.DisabledModels)
	if !ok {
		return Snapshot{}, fmt.Errorf("%w: disabled models must be at most %d model ids of up to 256 characters", ErrInvalidHarnessDefault, maxDisabledModels)
	}
	value.DisabledModels = disabled
	if err := s.store.SetHarnessDefault(ctx, agent, value, s.now()); err != nil {
		return Snapshot{}, err
	}
	return s.Get(ctx)
}
