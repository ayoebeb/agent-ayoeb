package disk

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"runtime"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
)

// Store is the part of AO's records the report reads.
type Store interface {
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
	ListProjects(ctx context.Context) ([]domain.ProjectRecord, error)
	ListWorkspaceRepos(ctx context.Context, projectID string) ([]domain.WorkspaceRepoRecord, error)
	ListSessionWorktrees(ctx context.Context, sessionID domain.SessionID) ([]domain.SessionWorktreeRecord, error)
	ListSessionCleanupFactsForSessions(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.SessionCleanupRecord, error)
	ListLiveReviewerHandles(ctx context.Context) ([]domain.ReviewerHandle, error)
	ListRunningReviewRuns(ctx context.Context) ([]domain.ReviewRun, error)
	SelectShellTerminalsBySessionID(ctx context.Context, sessionID domain.SessionID) ([]shellterm.ShellTerminalRecord, error)
	StorageUsage(ctx context.Context) (domain.StorageUsage, error)
	ListPRsBySession(ctx context.Context, sessionID domain.SessionID) ([]domain.PullRequest, error)
}

// Deps are what the report reads from. DataDir and Store are required.
type Deps struct {
	Store   Store
	DataDir string
	Logger  *slog.Logger
	// PullRequests asks GitHub; without it no pull request state is known.
	PullRequests PullRequestSource

	// The rest default to the machine's own.
	HomeDir string
	TempDir string
	Getenv  func(string) string
	Now     func() time.Time
}

// Service runs the report on request, one run at a time, and keeps the last
// finished one in memory.
type Service struct {
	deps Deps
	base context.Context

	mu      sync.Mutex
	state   State
	cancel  context.CancelFunc
	running sync.WaitGroup
}

// New builds the service. Cancelling ctx stops a run in progress.
func New(ctx context.Context, deps Deps) *Service {
	if deps.Logger == nil {
		deps.Logger = slog.Default()
	}
	if deps.HomeDir == "" {
		deps.HomeDir, _ = os.UserHomeDir()
	}
	if deps.TempDir == "" {
		deps.TempDir = os.TempDir()
	}
	if deps.Getenv == nil {
		deps.Getenv = os.Getenv
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{deps: deps, base: ctx}
}

// State returns what is running and the last finished report.
func (s *Service) State() State {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state
}

// Start begins a measurement unless one is running.
func (s *Service) Start() State {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.Running {
		return s.state
	}
	ctx, cancel := context.WithCancel(s.base)
	s.cancel = cancel
	started := s.deps.Now()
	s.state = State{Running: true, StartedAt: &started, Report: s.state.Report}
	s.running.Add(1)
	go s.runInBackground(ctx, cancel)
	return s.state
}

// Cancel stops a running measurement and keeps the previous report.
func (s *Service) Cancel() State {
	s.mu.Lock()
	cancel := s.cancel
	s.mu.Unlock()
	if cancel != nil {
		cancel()
		s.running.Wait()
	}
	return s.State()
}

// Wait blocks until no measurement is running.
func (s *Service) Wait() { s.running.Wait() }

func (s *Service) runInBackground(ctx context.Context, cancel context.CancelFunc) {
	defer s.running.Done()
	defer cancel()
	// Locked and never unlocked: the lowered priority ends with the thread.
	runtime.LockOSThread()
	lowerThreadPriority()

	report, err := s.measure(ctx)

	s.mu.Lock()
	defer s.mu.Unlock()
	s.cancel = nil
	next := State{Report: s.state.Report}
	switch {
	case errors.Is(err, context.Canceled) || ctx.Err() != nil:
	case err != nil:
		next.Error = err.Error()
		s.deps.Logger.Warn("disk report failed", "error", err)
	default:
		next.Report = &report
	}
	s.state = next
}

func (s *Service) step(step string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.Running {
		s.state.Step = step
	}
}
