package disk

// Cleanup: a dry-run plan first, then removing only what that plan lists and a
// fresh check still allows. Nothing here runs by itself; both steps are asked
// for by the user. Whatever cannot be told is kept. The one thing a plan can
// hold is old entries of AO's shared Go build cache (clean_gocache.go).

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"time"
)

// planTTL is how long a plan can be applied.
const planTTL = time.Hour

// CleanKind is what one item of a cleanup plan removes.
type CleanKind string

// CleanGoCache is the shared Go build cache.
const CleanGoCache CleanKind = "go_cache"

// CleanItem is one thing a plan would remove.
type CleanItem struct {
	Kind CleanKind `json:"kind" enum:"go_cache"`
	Path string    `json:"path"`
	// Bytes is what the item takes.
	Bytes int64 `json:"bytes"`
	// Count is the number of cache files.
	Count  int64  `json:"count"`
	Reason string `json:"reason"`

	files []goCacheFile
}

// CleanKept is something a plan leaves where it is, and why.
type CleanKept struct {
	Kind   CleanKind `json:"kind" enum:"go_cache"`
	Path   string    `json:"path"`
	Bytes  int64     `json:"bytes"`
	Reason string    `json:"reason"`
}

// CleanPlan is the dry run: what applying it would remove, and what stays.
type CleanPlan struct {
	ID        string    `json:"id"`
	CreatedAt time.Time `json:"createdAt"`
	ExpiresAt time.Time `json:"expiresAt"`
	// FreesBytes is the disk space the items would give back.
	FreesBytes int64       `json:"freesBytes"`
	Items      []CleanItem `json:"items"`
	Kept       []CleanKept `json:"kept"`
	// LogPath is where every removal is written down.
	LogPath string `json:"logPath"`
}

// CleanOutcome is what happened to one item of an applied plan.
type CleanOutcome struct {
	Kind CleanKind `json:"kind" enum:"go_cache"`
	Path string    `json:"path"`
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
	// OperationID names the plan or apply this state is of. A client reads its
	// own result and cancels only its own run by it.
	OperationID string     `json:"operationId,omitempty"`
	Running     bool       `json:"running"`
	Phase       CleanPhase `json:"phase,omitempty" enum:"planning,applying"`
	Step        string     `json:"step,omitempty"`
	// Error is why the last request produced no plan, or stopped early.
	Error string `json:"error,omitempty"`
	// Plan is the plan that can still be applied.
	Plan   *CleanPlan   `json:"plan,omitempty"`
	Result *CleanResult `json:"result,omitempty"`
}

// keptOperations is how many finished operations stay readable by id.
const keptOperations = 20

// Errors a request can be refused with.
var (
	ErrOperationNotFound = errors.New("no such cleanup operation; it is too old, or the daemon restarted")
	ErrCleanBusy         = errors.New("a cleanup is already running")
	ErrPlanNotFound      = errors.New("no such cleanup plan; it was applied, replaced, or the daemon restarted")
	ErrPlanExpired       = errors.New("the cleanup plan has expired")
)

// cleanLogPath is the file every removal is written to.
func (s *Service) cleanLogPath() string { return filepath.Join(s.deps.DataDir, "disk-cleanup.log") }

// CleanState returns the latest operation: what is running, or the open plan or
// last result.
func (s *Service) CleanState() CleanState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.openPlanOnly(s.clean)
}

// CleanOperation returns the state of the operation with this id.
func (s *Service) CleanOperation(id string) (CleanState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.clean.OperationID == id && id != "" {
		return s.openPlanOnly(s.clean), nil
	}
	if state, found := s.operations[id]; found {
		return s.openPlanOnly(state), nil
	}
	return CleanState{}, ErrOperationNotFound
}

// openPlanOnly hides a plan that can no longer be applied.
func (s *Service) openPlanOnly(state CleanState) CleanState {
	if state.Plan != nil && !s.deps.Now().Before(state.Plan.ExpiresAt) {
		state.Plan = nil
	}
	return state
}

// PlanCleanup builds a plan afresh. It removes nothing. One operation runs at a
// time, and nobody joins another's.
func (s *Service) PlanCleanup() (CleanState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.clean.Running {
		return s.clean, ErrCleanBusy
	}
	err := s.startClean(CleanPlanning, func(ctx context.Context) (func(*CleanState), error) {
		plan, err := s.buildPlan(ctx)
		return func(state *CleanState) { state.Plan = plan }, err
	})
	return s.clean, err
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
	err := s.startClean(CleanApplying, func(ctx context.Context) (func(*CleanState), error) {
		result, err := s.applyPlan(ctx, plan)
		return func(state *CleanState) { state.Result = result }, err
	})
	return s.clean, err
}

// CancelCleanup stops the operation with this id if it is the one running, and
// returns its state. Another operation is left alone. What was already removed
// stays removed and is in the log.
func (s *Service) CancelCleanup(id string) (CleanState, error) {
	s.mu.Lock()
	var run *measurement
	if s.clean.OperationID == id {
		run = s.cleanRun
	}
	s.mu.Unlock()
	if run != nil {
		run.cancel()
		<-run.done
	}
	return s.CleanOperation(id)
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

// startClean runs work in the background as a new operation. The caller holds
// s.mu.
func (s *Service) startClean(phase CleanPhase, work func(context.Context) (func(*CleanState), error)) error {
	id, err := randomID()
	if err != nil {
		return err
	}
	s.clean = CleanState{OperationID: id, Running: true, Phase: phase, Step: "Go build cache"}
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
		next := CleanState{OperationID: id}
		publish(&next)
		if err != nil {
			next.Error = err.Error()
			s.deps.Logger.Warn("disk cleanup failed", "error", err)
		}
		s.clean = next
		if s.operations == nil {
			s.operations = map[string]CleanState{}
		}
		s.operations[id] = next
		s.operationIDs = append(s.operationIDs, id)
		if len(s.operationIDs) > keptOperations {
			delete(s.operations, s.operationIDs[0])
			s.operationIDs = s.operationIDs[1:]
		}
	}()
	return nil
}

func randomID() (string, error) {
	id := make([]byte, 6)
	if _, err := rand.Read(id); err != nil {
		return "", fmt.Errorf("make an id: %w", err)
	}
	return hex.EncodeToString(id), nil
}

func (s *Service) buildPlan(ctx context.Context) (*CleanPlan, error) {
	plan := &CleanPlan{Items: []CleanItem{}, Kept: []CleanKept{}, LogPath: s.cleanLogPath()}
	s.planGoCache(ctx, plan)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	for _, item := range plan.Items {
		plan.FreesBytes += item.Bytes
	}
	id, err := randomID()
	if err != nil {
		return nil, err
	}
	plan.ID = id
	plan.CreatedAt = s.deps.Now()
	plan.ExpiresAt = plan.CreatedAt.Add(planTTL)
	return plan, nil
}

// applyPlan works through the plan. An entry that fails a check is skipped and
// says why; only a log that cannot be written, or cancellation, stops the run.
func (s *Service) applyPlan(ctx context.Context, plan *CleanPlan) (*CleanResult, error) {
	result := &CleanResult{PlanID: plan.ID, Outcomes: []CleanOutcome{}, LogPath: s.cleanLogPath()}
	finish := func(err error) (*CleanResult, error) {
		result.FinishedAt = s.deps.Now()
		return result, err
	}
	// Before anything is removed: without the log, nothing is.
	log, err := s.openCleanLog(plan.ID)
	if err != nil {
		return finish(fmt.Errorf("nothing was removed: the cleanup log cannot be written: %w", err))
	}
	defer func() { _ = log.close() }()

	for _, item := range plan.Items {
		outcome := CleanOutcome{Kind: item.Kind, Path: item.Path}
		err := s.applyGoCache(ctx, log, item, &outcome)
		result.FreedBytes += outcome.Bytes
		result.Outcomes = append(result.Outcomes, outcome)
		if err != nil {
			return finish(err)
		}
	}
	return finish(nil)
}
