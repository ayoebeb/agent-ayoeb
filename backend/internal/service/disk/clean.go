package disk

// Cleanup: a dry-run plan first, then removing only what that plan lists and a
// fresh check still allows. Nothing here runs by itself; both steps are asked
// for by the user. Whatever cannot be told is kept.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const (
	// planTTL is how long a plan can be applied.
	planTTL = time.Hour
	// eventKeep is how long the raw provider events of an ended session are kept.
	eventKeep = 7 * 24 * time.Hour
)

// CleanKind is what one item of a cleanup plan removes.
type CleanKind string

// The kinds a plan can hold.
const (
	CleanWorktree       CleanKind = "worktree"
	CleanGoCache        CleanKind = "go_cache"
	CleanDatabaseEvents CleanKind = "database_events"
	CleanDatabaseSpace  CleanKind = "database_space"
)

// CleanItem is one thing a plan would remove.
type CleanItem struct {
	Kind CleanKind `json:"kind" enum:"worktree,go_cache,database_events,database_space"`
	Path string    `json:"path"`
	// Bytes is what the item takes. For database events it is the payload inside
	// the database file; the disk gets it back through the database space item.
	Bytes int64 `json:"bytes"`
	// Count is the number of cache files or database rows.
	Count     int64  `json:"count"`
	SessionID string `json:"sessionId,omitempty"`
	Reason    string `json:"reason"`

	files []goCacheFile
	ended []domain.EndedSessionEvents
}

// CleanKept is something a plan leaves where it is, and why.
type CleanKept struct {
	Kind      CleanKind `json:"kind" enum:"worktree,go_cache,database_events,database_space"`
	Path      string    `json:"path"`
	Bytes     int64     `json:"bytes"`
	SessionID string    `json:"sessionId,omitempty"`
	Reason    string    `json:"reason"`
}

// CleanPlan is the dry run: what applying it would remove, and what stays.
type CleanPlan struct {
	ID        string    `json:"id"`
	CreatedAt time.Time `json:"createdAt"`
	ExpiresAt time.Time `json:"expiresAt"`
	// FreesBytes is the disk space the items would give back, about.
	FreesBytes int64       `json:"freesBytes"`
	Items      []CleanItem `json:"items"`
	Kept       []CleanKept `json:"kept"`
	// LogPath is where every removal is written down.
	LogPath string `json:"logPath"`
}

// CleanOutcome is what happened to one item of an applied plan.
type CleanOutcome struct {
	Kind      CleanKind `json:"kind" enum:"worktree,go_cache,database_events,database_space"`
	Path      string    `json:"path"`
	SessionID string    `json:"sessionId,omitempty"`
	// Removed is set when anything of the item was removed.
	Removed bool  `json:"removed"`
	Bytes   int64 `json:"bytes"`
	Count   int64 `json:"count"`
	// Skipped says what was left behind and why.
	Skipped string `json:"skipped,omitempty"`
}

// CleanResult is an applied plan.
type CleanResult struct {
	PlanID     string    `json:"planId"`
	FinishedAt time.Time `json:"finishedAt"`
	// FreedBytes is the disk space given back by what was removed.
	FreedBytes int64          `json:"freedBytes"`
	Outcomes   []CleanOutcome `json:"outcomes"`
	LogPath    string         `json:"logPath"`
}

// CleanPhase is what a running cleanup is doing.
type CleanPhase string

// The two things that can be asked for.
const (
	CleanPlanning CleanPhase = "planning"
	CleanApplying CleanPhase = "applying"
)

// CleanState is the cleanup as a client sees it.
type CleanState struct {
	Running bool       `json:"running"`
	Phase   CleanPhase `json:"phase,omitempty" enum:"planning,applying"`
	Step    string     `json:"step,omitempty"`
	// Error is why the last request produced no plan or result.
	Error string `json:"error,omitempty"`
	// Plan is the plan that can still be applied.
	Plan   *CleanPlan   `json:"plan,omitempty"`
	Result *CleanResult `json:"result,omitempty"`
}

// Errors an apply can be refused with.
var (
	ErrCleanBusy    = errors.New("a cleanup is already running")
	ErrPlanNotFound = errors.New("no such cleanup plan; it was applied, replaced, or the daemon restarted")
	ErrPlanExpired  = errors.New("the cleanup plan has expired")
)

// CleanStore is what pruning the database needs.
type CleanStore interface {
	PrunableProviderEvents(ctx context.Context, endedBefore time.Time) ([]domain.EndedSessionEvents, error)
	PruneProviderEvents(ctx context.Context, session domain.EndedSessionEvents) (rows, bytes int64, err error)
	DatabaseSpace(ctx context.Context) (domain.DatabaseSpace, error)
	IncrementalVacuum(ctx context.Context, pages int64) error
	CheckpointPassive(ctx context.Context) error
}

// RemoveWorkspaceFunc tears down an ended session's workspace through AO's own
// teardown (sessionmanager.Manager.RemoveEndedWorkspace). verify is asked before
// anything is touched and again right before the directory goes, noTerminal
// right before terminals are gated; an error from either keeps the workspace.
type RemoveWorkspaceFunc func(ctx context.Context, id domain.SessionID, verify, noTerminal func(context.Context) error) error

// cleanLogPath is the file every removal is written to.
func (s *Service) cleanLogPath() string { return filepath.Join(s.deps.DataDir, "disk-cleanup.log") }

// CleanState returns what is running, the open plan and the last result.
func (s *Service) CleanState() CleanState {
	s.mu.Lock()
	defer s.mu.Unlock()
	state := s.clean
	if state.Plan != nil && !s.deps.Now().Before(state.Plan.ExpiresAt) {
		state.Plan = nil
	}
	return state
}

// PlanCleanup measures afresh and builds a plan. It removes nothing. While a
// cleanup runs it only reports that one.
func (s *Service) PlanCleanup() CleanState {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.clean.Running {
		return s.clean
	}
	s.clean = CleanState{Running: true, Phase: CleanPlanning}
	s.startClean(func(ctx context.Context) (func(*CleanState), error) {
		plan, err := s.buildPlan(ctx)
		return func(state *CleanState) { state.Plan = plan }, err
	})
	return s.clean
}

// ApplyCleanup removes the items of the plan with this id that still pass a
// fresh check. A plan is applied once.
func (s *Service) ApplyCleanup(planID string) (CleanState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case s.clean.Running:
		return s.clean, ErrCleanBusy
	case s.clean.Plan == nil || s.clean.Plan.ID != planID:
		return s.clean, ErrPlanNotFound
	case !s.deps.Now().Before(s.clean.Plan.ExpiresAt):
		return s.clean, ErrPlanExpired
	}
	plan := s.clean.Plan
	s.clean = CleanState{Running: true, Phase: CleanApplying}
	s.startClean(func(ctx context.Context) (func(*CleanState), error) {
		result, err := s.applyPlan(ctx, plan)
		return func(state *CleanState) { state.Result = result }, err
	})
	return s.clean, nil
}

// CancelCleanup stops a running plan or apply. What was already removed stays
// removed and is in the log.
func (s *Service) CancelCleanup() CleanState {
	s.mu.Lock()
	run := s.cleanRun
	s.mu.Unlock()
	if run != nil {
		run.cancel()
		<-run.done
	}
	return s.CleanState()
}

// WaitCleanup blocks until the cleanup running now has ended.
func (s *Service) WaitCleanup() {
	s.mu.Lock()
	run := s.cleanRun
	s.mu.Unlock()
	if run != nil {
		<-run.done
	}
}

// startClean runs work in the background. The caller holds s.mu.
func (s *Service) startClean(work func(context.Context) (func(*CleanState), error)) {
	ctx, cancel := context.WithCancel(s.base)
	run := &measurement{cancel: cancel, done: make(chan struct{})}
	s.cleanRun = run
	go func() {
		defer close(run.done)
		defer cancel()
		// Locked and never unlocked: the lowered priority ends with the thread.
		runtime.LockOSThread()
		lowerThreadPriority()
		publish, err := work(ctx)

		s.mu.Lock()
		defer s.mu.Unlock()
		s.cleanRun = nil
		next := CleanState{}
		publish(&next)
		if err != nil {
			next.Error = err.Error()
			s.deps.Logger.Warn("disk cleanup failed", "error", err)
		}
		s.clean = next
	}()
}

func (s *Service) cleanStep(step string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.clean.Running {
		s.clean.Step = step
	}
}

func (s *Service) buildPlan(ctx context.Context) (*CleanPlan, error) {
	s.cleanStep("measuring")
	report, err := s.measure(ctx)
	if err != nil {
		return nil, err
	}
	// The report page shows what the plan was made from.
	s.mu.Lock()
	if !s.state.Running {
		s.state.Report = &report
	}
	s.mu.Unlock()

	plan := &CleanPlan{Items: []CleanItem{}, Kept: []CleanKept{}, LogPath: s.cleanLogPath()}
	s.planWorktrees(plan, report)
	s.cleanStep("Go build cache")
	s.planGoCache(ctx, plan)
	s.cleanStep("database")
	s.planDatabase(ctx, plan)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	for _, item := range plan.Items {
		if item.Kind != CleanDatabaseEvents {
			plan.FreesBytes += item.Bytes
		}
	}
	id := make([]byte, 6)
	if _, err := rand.Read(id); err != nil {
		return nil, fmt.Errorf("make a plan id: %w", err)
	}
	plan.ID = hex.EncodeToString(id)
	plan.CreatedAt = s.deps.Now()
	plan.ExpiresAt = plan.CreatedAt.Add(planTTL)
	return plan, nil
}

// applyPlan works through the plan. An item that fails a check is skipped and
// says why; only a log that cannot be written, or cancellation, stops the run.
func (s *Service) applyPlan(ctx context.Context, plan *CleanPlan) (*CleanResult, error) {
	result := &CleanResult{PlanID: plan.ID, Outcomes: []CleanOutcome{}, LogPath: s.cleanLogPath()}
	finish := func(err error) (*CleanResult, error) {
		result.FinishedAt = s.deps.Now()
		return result, err
	}
	// Before anything is removed: without the log, nothing is.
	log, err := openCleanLog(s.cleanLogPath(), plan.ID, s.deps.Now)
	if err != nil {
		return finish(fmt.Errorf("nothing was removed: the cleanup log cannot be written: %w", err))
	}
	defer func() { _ = log.close() }()

	for _, item := range plan.Items {
		if err := ctx.Err(); err != nil {
			return finish(err)
		}
		outcome := CleanOutcome{Kind: item.Kind, Path: item.Path, SessionID: item.SessionID}
		switch item.Kind {
		case CleanWorktree:
			s.cleanStep("worktree " + filepath.Base(item.Path))
			err = s.applyWorktree(ctx, log, item, &outcome)
			result.FreedBytes += outcome.Bytes
		case CleanGoCache:
			s.cleanStep("Go build cache")
			err = s.applyGoCache(ctx, log, item, &outcome)
			result.FreedBytes += outcome.Bytes
		case CleanDatabaseEvents:
			s.cleanStep("database events")
			err = s.applyDatabaseEvents(ctx, log, item, &outcome)
		case CleanDatabaseSpace:
			s.cleanStep("database space")
			err = s.applyDatabaseSpace(ctx, log, item, &outcome)
			result.FreedBytes += outcome.Bytes
		}
		result.Outcomes = append(result.Outcomes, outcome)
		if err != nil {
			return finish(err)
		}
	}
	return finish(nil)
}

// isPlainDir reports whether path is a real directory: not a link or junction.
func isPlainDir(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir()
}
