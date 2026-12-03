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

	// GoCacheDir is the Go build cache AO owns (config.Config.ManagedGoCache),
	// the only folder a cleanup removes from; "" means there is none.
	GoCacheDir string
	// GoCacheLimitGB is the Go build cache limit the report sets the cache against;
	// nil or 0 means no limit. Only an applied cleanup plan trims the cache to it.
	GoCacheLimitGB func(context.Context) (int, error)

	// The rest default to the machine's own.
	HomeDir string
	TempDir string
	Getenv  func(string) string
	Now     func() time.Time

	// onGit sees the directory of every git command; tests only.
	onGit func(dir string)
	// listProcesses defaults to the machine's processes; tests replace it.
	listProcesses func(context.Context) ([]runningProcess, error)
	// gigabyte is the unit of the Go cache limit; tests make it small.
	gigabyte int64
	// wrapLog replaces the cleanup log's file; tests make it fail.
	wrapLog func(logFile) logFile
	// beforeUnlink runs between the last check of an entry and its removal;
	// tests swap folders there.
	beforeUnlink func(path string)
}

// Service runs the report on request, one run at a time, and keeps the last
// finished one in memory.
type Service struct {
	deps Deps
	base context.Context

	mu    sync.Mutex
	state State
	// current is the run in progress, if any.
	current *measurement
	// clean is the cleanup as clients see it; cleanRun is the one in progress.
	clean    CleanState
	cleanRun *measurement
	// operations are the finished ones by id, the last few, so a client reads its
	// own result after another has started; operationIDs is their order.
	operations   map[string]CleanState
	operationIDs []string
}

// measurement is one run: how to stop it and when it has ended.
type measurement struct {
	cancel context.CancelFunc
	done   chan struct{}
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
	if deps.gigabyte == 0 {
		deps.gigabyte = 1 << 30
	}
	if deps.listProcesses == nil {
		deps.listProcesses = listProcesses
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
	run := &measurement{cancel: cancel, done: make(chan struct{})}
	s.current = run
	started := s.deps.Now()
	s.state = State{Running: true, StartedAt: &started, Report: s.state.Report}
	go s.runInBackground(ctx, run)
	return s.state
}

// Cancel stops a running measurement and keeps the previous report.
func (s *Service) Cancel() State {
	if run := s.currentRun(); run != nil {
		run.cancel()
		<-run.done
	}
	return s.State()
}

// Wait blocks until the measurement running now has ended.
func (s *Service) Wait() {
	if run := s.currentRun(); run != nil {
		<-run.done
	}
}

func (s *Service) currentRun() *measurement {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.current
}

func (s *Service) runInBackground(ctx context.Context, run *measurement) {
	// Closed last, after the state below is published and unlocked.
	defer close(run.done)
	defer run.cancel()
	// Locked and never unlocked: the lowered priority ends with the thread.
	runtime.LockOSThread()
	lowerThreadPriority()

	report, err := s.measure(ctx)

	s.mu.Lock()
	defer s.mu.Unlock()
	s.current = nil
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
