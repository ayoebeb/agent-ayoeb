// Package daemon owns the Agent Orchestrator backend process: config loading,
// loopback HTTP serving, durable storage, CDC fan-out, lifecycle wiring, and
// graceful shutdown.
package daemon

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	claudecodeagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	codexagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/codex"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/modelcatalog"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agentaccount"
	chatdriveracp "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	chatdriverregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/cuadriver"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/reviewer"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/runtime/runtimeselect"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/systemexec"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/autopilot"
	"github.com/aoagents/agent-orchestrator/backend/internal/autoreview"
	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/browserstream"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/codexops"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/daemon/supervisor"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/notify"
	usagepipeline "github.com/aoagents/agent-orchestrator/backend/internal/observe/usage"
	"github.com/aoagents/agent-orchestrator/backend/internal/orchestratorwait"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/presence"
	"github.com/aoagents/agent-orchestrator/backend/internal/preview"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/push"
	"github.com/aoagents/agent-orchestrator/backend/internal/push/standalerts"
	"github.com/aoagents/agent-orchestrator/backend/internal/push/webpush"
	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
	agentsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/agent"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentaccounts"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentauth"
	assistantsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/assistant"
	awakesvc "github.com/aoagents/agent-orchestrator/backend/internal/service/awake"
	browsersvc "github.com/aoagents/agent-orchestrator/backend/internal/service/browser"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/computeruse"
	cuesvc "github.com/aoagents/agent-orchestrator/backend/internal/service/cue"
	devimportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/devimport"
	disksvc "github.com/aoagents/agent-orchestrator/backend/internal/service/disk"
	fsbrowsersvc "github.com/aoagents/agent-orchestrator/backend/internal/service/fsbrowser"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/githubpat"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/hookprocess"
	importsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/importer"
	linkpreviewsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/linkpreview"
	mailsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/mail"
	morningsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/morning"
	notificationsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/notification"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/permissionmemory"
	prsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/pr"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionimport"
	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellagent"
	standsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/stand"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/systemcheck"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/systeminstall"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/terminaltitle"
	usagesvc "github.com/aoagents/agent-orchestrator/backend/internal/service/usage"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/usagelimit"
	whereamisvc "github.com/aoagents/agent-orchestrator/backend/internal/service/whereami"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/workerkeeper"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/skillassets"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/terminal"
)

// usageReconcileTick is the safety-net interval for the usage pipeline
// reconcile: hookless resume transcripts and silently lost fsnotify watches
// are healed on this cadence even when no event or hook fires.
const usageReconcileTick = 3 * time.Minute

const chatHibernateSweepTick = 30 * time.Second

// usageLimitSweepEvery is how often the usage-limit watcher looks for new stops
// and a due resume. Resumes are further spaced by the watcher's own stagger.
const usageLimitSweepEvery = 5 * time.Second

// workspaceCleanupSweepTick paces the terminated-session cleanup reconcile.
// Its work is retry and bookkeeping, not anything a user waits on.
const workspaceCleanupSweepTick = 10 * time.Minute

// Session Manager asserts the terminal input gate's optional capabilities at
// runtime: a signature drift compiles but silently turns the send guard's
// keystroke fence off (#5711).
var _ interface {
	sessionmanager.TerminalInputGate
	sessionmanager.TerminalInputObserver
	sessionmanager.TerminalInputFencer
} = (*terminal.Manager)(nil)

// daemonShutdownContext separates worker cancellation from signal cleanup.
// Keep stopSignals deferred until restoration and all shutdown stages finish:
// a second SIGTERM must not restore the default process-termination behavior.
func daemonShutdownContext() (ctx context.Context, cancelWorkers, stopSignals context.CancelFunc) {
	signalCtx, stopSignals := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	ctx, cancelWorkers = context.WithCancel(signalCtx)
	return ctx, cancelWorkers, stopSignals
}

// Run starts the daemon and blocks until it exits. SIGINT/SIGTERM drive
// graceful shutdown through the HTTP server and background workers.
func Run(buildVersion string) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	cfg.Telemetry.AppVersion = telemetryAppVersion(cfg.Telemetry.AppVersion, buildVersion)
	// Children inherit os.Environ(); the export settings stay in cfg only.
	config.ScrubTelemetryEnv()
	// A daemon started from an AO shell tab must not pass that tab's marker to
	// the agents it launches, or none of them would name itself to the daemon.
	// Shell tabs set it again explicitly.
	_ = os.Unsetenv(caller.ShellTerminalEnv)
	if cwd, err := os.Getwd(); err == nil {
		cfg.StartupWorkingDirectory = cwd
	}
	if err := stabilizeWorkingDirectory(cfg.DataDir); err != nil {
		return err
	}
	ignoreBrokenPipeSignal()

	log := newLogger()
	var browserRuntimeToken, elevationSecret string
	if os.Getenv(browserruntime.RuntimeTokenStdinEnv) == "1" {
		handoff, handoffErr := readDesktopHandoff(os.Stdin)
		if handoffErr != nil {
			return handoffErr
		}
		browserRuntimeToken, elevationSecret = handoff.browserRuntimeToken, handoff.elevationSecret
	}
	if browserRuntimeToken == "" {
		browserRuntimeToken, err = browserruntime.NewToken()
		if err != nil {
			return err
		}
	}
	browserAuthority := browsersvc.NewAuthority()
	browserBroker := browserruntime.New(log, browserRuntimeToken)
	chrome := newChromeMode(cfg, log)
	var browserLifecycle sessionmanager.BrowserLifecycle = browserBroker
	if chrome != nil {
		browserLifecycle = chrome.lifecycle(browserBroker)
	}
	browserStreamBroker := browserstream.New(log, browserRuntimeToken)

	// Fail fast only if a daemon is genuinely still serving the recorded port.
	// CheckStale confirms the run-file's PID is alive, but that alone is not
	// proof a predecessor owns the port: the file leaks when the daemon is hard
	// killed without a graceful shutdown (the norm on Windows, where the desktop
	// supervisor can only TerminateProcess it), and Windows reuses the recorded
	// PID for unrelated processes. So a "live" PID is verified against an actual
	// /healthz probe; a run-file left by a crashed/hard-killed/reused-PID
	// predecessor is treated as stale and overwritten when the new server starts.
	if live, err := runfile.CheckStale(cfg.RunFilePath); err != nil {
		return fmt.Errorf("inspect run-file: %w", err)
	} else if live != nil && runFileOwnerServing(&http.Client{Timeout: staleProbeTimeout}, config.LoopbackHost, live) {
		return fmt.Errorf("daemon already running (pid %d, port %d); refusing to start", live.PID, live.Port)
	}

	// Take the data-directory lock before touching SQLite. The run-file check
	// above only proves nobody else owns this port/run file; it says nothing
	// about the data dir, so a second daemon with a different AO_PORT/AO_RUN_FILE
	// but the same AO_DATA_DIR would otherwise open and hot-migrate the database
	// underneath the first daemon, invalidating its prepared statements against
	// the new schema (issue #3716). The lock is scoped to the data dir alone and
	// is held until Run returns; a crashed holder's lock is dropped by the OS, so
	// a successor reclaims it with no stale-lock bookkeeping.
	//
	// A desktop takeover spawns this daemon as soon as the old one's /healthz
	// goes dark, which happens when its shutdown starts. The old daemon's whole
	// shutdown is a drain of the HTTP listener (T = ShutdownTimeout) followed by
	// named steps, each with its own cap (shutdown_guard.go counts them all,
	// with I = installerShutdownTimeout for the harness installer). The wait
	// below is that drain, the sum of the step caps, one stage of margin and a
	// short exit reserve, about 10 minutes by default.
	//
	// Run's waits used to have no limit, so a predecessor stuck in one made this
	// daemon exit 75 and stay down. Now a step past its cap is logged and
	// skipped, and a shutdown past the hard limit (the sum of the caps plus one
	// stage), deferred cleanups included, logs the hanging step and all
	// goroutine stacks and ends the process, so the OS releases this lock. The
	// hard limit and this wait come from the same newShutdownLimits call: the
	// hard limit always ends before this wait does. Not covered: a predecessor
	// that hangs before shutdown starts, or in code that runs after Run returns.
	installerShutdownTimeout := max(cfg.ShutdownTimeout, cmp.Or(cfg.InstallerShutdownTimeout, systeminstall.DefaultShutdownTimeout()))
	limits := newShutdownLimits(cfg.ShutdownTimeout, installerShutdownTimeout)
	guard := newShutdownGuard(log, limits)
	// The first defer, so it runs after every other cleanup of Run.
	defer guard.Disarm()
	dataDirLock, err := lockDataDir(context.Background(), cfg.DataDir, cmp.Or(cfg.DataDirLockWait, limits.TakeoverWait), log)
	if err != nil {
		return err
	}
	defer func() { _ = dataDirLock.Release() }()

	// Open the durable store and bring up the CDC substrate: DB triggers capture
	// changes into change_log, the poller tails it, and the broadcaster fans
	// events out to live transports.
	store, err := sqlite.Open(cfg.DataDir)
	if err != nil {
		return fmt.Errorf("open store: %w", err)
	}
	defer func() {
		if !guard.Step("close store", limits.Step, func() { _ = store.Close() }) {
			// A query still holds the store. Releasing the data-dir lock now would
			// let a new daemon open a database this process may still write to, so
			// the process ends and the OS releases the lock.
			guard.ForceExit("store did not close")
		}
	}()
	if _, err := store.RequeueClaimedReports(context.Background()); err != nil {
		return fmt.Errorf("recover report delivery claims: %w", err)
	}
	// Refresh the embedded using-ao skill into the data dir so worker sessions
	// in any project can read the ao CLI catalog from a stable absolute path.
	// Non-fatal: the skill is an enhancement over `ao --help`, not required.
	if err := skillassets.Install(cfg.DataDir); err != nil {
		log.Warn("install using-ao skill", "err", err)
	}
	// Before any session starts: an AppImage remounts under a new path on every
	// launch, so sessions get a link under the data dir that follows it. The
	// installed Windows app gets a copy there that every start refreshes, so a chat
	// that outlives an update still runs the current ao.
	if err := agentlaunch.UseStableExecutable(cfg.DataDir, os.Getenv); err != nil {
		log.Warn("keep a stable ao for sessions", "err", err)
	}

	telemetrySink := newTelemetrySink(cfg, store, log)
	recordSlowWriteLocks(store, telemetrySink)
	defer func() {
		guard.StepCtx("telemetry flush", telemetryCloseTimeout, func(ctx context.Context) { _ = telemetrySink.Close(ctx) })
	}()
	telemetrySink.Emit(context.Background(), ports.TelemetryEvent{
		Name:       "ao.daemon.started",
		Source:     "daemon",
		OccurredAt: time.Now().UTC(),
		Level:      ports.TelemetryLevelInfo,
		Payload: map[string]any{
			"port":  cfg.Port,
			"agent": cfg.Agent,
		},
	})

	// signal.NotifyContext cancels ctx on SIGINT/SIGTERM, which drives the
	// graceful shutdown inside Server.Run and stops the background goroutines.
	ctx, stop, stopSignals := daemonShutdownContext()
	defer stopSignals()
	defer stop()
	cdcPipe, err := startCDC(ctx, store, log)
	if err != nil {
		return err
	}

	// Terminal streaming: the selected platform runtime supplies the
	// attach Stream and liveness; the CDC broadcaster feeds the session-state channel. The manager
	// is handed to httpd, which mounts it at /mux. Raw PTY bytes never flow
	// through the CDC change_log -- only session-state events do.
	runtimeAdapter := runtimeselect.New(log, cfg.RunFilePath)
	managedPreview := previewserver.New(log, cfg.DataDir)
	termMgr := terminal.NewManager(runtimeAdapter, cdcPipe.Broadcaster, log)
	defer guard.Step("terminal manager close", limits.Step, termMgr.Close)

	// The agent messenger sends validated user input to the session's live
	// runtime pane. Keep this path small until durable inbox semantics are needed.
	// Built before the Lifecycle Manager so the LCM can use it for SCM-driven
	// agent nudges (CI failure, review feedback, merge conflict).
	lifecycleMessenger := newModeAwareMessenger()
	notificationHub := notify.NewHub()
	notificationBarrier := &sync.Mutex{}
	notifier := notificationsvc.New(notificationsvc.Deps{
		Store: store, Publisher: notificationHub, Barrier: notificationBarrier, Logger: log,
	})
	// The settings service is built further down, once the chat drivers exist;
	// the notification writer needs two of its answers before that, so it reads
	// them through this late-bound reference.
	var settingsRef atomic.Pointer[settingssvc.Service]
	// Autopilot is built after the chat and session services it drives. Until then
	// nothing is suppressed, so no notification is ever lost to a half-started daemon.
	var autopilotRef atomic.Pointer[autopilot.Service]
	// The Stand screen: what waits on the user. Its session side is bound once
	// that exists.
	standSvc := standsvc.New(standsvc.Deps{Store: store})
	notificationWriter := notify.New(notify.Deps{
		Store: store, Publisher: notificationHub, Barrier: notificationBarrier,
		// Autopilot answers the permission requests of the Chat sessions it covers
		// by policy, so a "needs your input" notification for them would only flash.
		Suppress: func(ctx context.Context, intent ports.NotificationIntent) bool {
			svc := autopilotRef.Load()
			return svc != nil && svc.AnswersApprovalsFor(ctx, intent.SessionID)
		},
		ProjectName: func(ctx context.Context, id domain.ProjectID) string {
			project, ok, err := store.GetProject(ctx, string(id))
			if err != nil || !ok {
				return ""
			}
			return project.DisplayName
		},
		// Until settings are wired (or when they cannot be read) the distinct
		// notification stays on: an orchestrator waiting on the user must not go
		// quiet because of a settings hiccup.
		WaitingEnabled: func(ctx context.Context) bool {
			svc := settingsRef.Load()
			if svc == nil {
				return true
			}
			enabled, _, err := svc.OrchestratorWaiting(ctx)
			return err != nil || enabled
		},
	})
	// Resolution transitions that happened while the daemon was down never
	// reached lifecycle, so re-check open notifications against the durable
	// session/PR facts before serving. Best-effort: a failure here only leaves
	// stale rows in the unresolved list, never blocks startup.
	if err := notificationWriter.Reconcile(ctx); err != nil {
		log.Warn("notification resolution reconcile failed", "err", err)
	}

	// Bring up the Lifecycle Manager and the reaper first: it makes the session
	// lifecycle write path live (reducer write -> store -> DB trigger ->
	// change_log -> poller -> broadcaster) and gives startSession the shared LCM.
	// The agent resolver is built before the LCM so lifecycle can consume the
	// adapter-declared active-turn steering capability; startSession reuses it.
	defaultAgent := cfg.Agent
	if defaultAgent == "" {
		defaultAgent = config.DefaultAgent
	}
	agents, err := buildAgentResolver(defaultAgent, log)
	if err != nil {
		stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return fmt.Errorf("wire agent resolver: %w", err)
	}
	messenger := newSessionMessenger(store, runtimeAdapter, log, agents)

	lcStack := startLifecycle(ctx, cfg.DataDir, store, runtimeAdapter, lifecycleMessenger, notificationWriter, telemetrySink, agents, log)

	// Wire the controller-facing session service over the same store + LCM, the
	// selected runtime, routed git/scratch workspaces, the per-session agent
	// resolver (AO_AGENT validated here for compatibility), and the agent
	// messenger, then mount it on the API.
	var agentSvc *agentsvc.Service
	var agentAccountSvc *agentaccounts.Service
	chatDrivers := chatdriverregistry.Build(log, func() {
		if agentSvc == nil {
			return
		}
		agentSvc.InvalidateAgentAuthentication(string(domain.HarnessClaudeCode))
		agentSvc.RecheckAgent(string(domain.HarnessClaudeCode))
	})

	// Daemon-owned preferences. The store's type is field-compatible with the
	// service's, adapted here so neither package imports the other. Offering
	// gates ride along: they are boot-time config, not stored preferences.
	settingsSvc := settingssvc.New(
		settingsStore{store: store},
		chatDrivers,
		settingssvc.OfferingFromConfig(cfg),
		func() time.Time { return time.Now().UTC() },
	)
	settingsRef.Store(settingsSvc)

	// Tells the user when a project's orchestrator is waiting for them, and once
	// more if it still is after the configured delay.
	orchestratorWaiting := orchestratorwait.New(orchestratorwait.Deps{
		Store: store, Notifier: notificationWriter, Settings: settingsSvc, Cards: standSvc,
	})
	go func() {
		orchestratorWaiting.RunReminders(ctx)
	}()

	// Chat service. The driver registry is the capability gate: a harness with no
	// registered driver cannot start in chat mode, so an unsupported request fails
	// loudly instead of silently becoming a TUI session.
	var sessMgr sessionLifecycle
	// The session's own account (a saved one, or this computer's login) is read
	// again off the chat path; the CLI probe can take seconds.
	recheckSessionAccount := func(sessionID domain.SessionID, harness domain.AgentHarness) {
		if accounts := agentAccountSvc; accounts != nil {
			go func() {
				accounts.RecheckSessionAccount(ctx, sessionID, harness)
			}()
		}
	}
	// The review and chat services and the hook route start before the SCM
	// observer they ask for early refreshes, so they hold a late-bound handle.
	reviewRefresher := &scmReviewRefresher{}
	// "Always allow" choices a user made, remembered per project: kept in the
	// daemon's own store, written into each new Claude Code session workspace.
	permissionMemory := permissionmemory.New(permissionmemory.Options{
		Store:       store,
		Sessions:    store,
		AddRules:    claudecodeagent.AddPermissionRules,
		RemoveRules: claudecodeagent.RemovePermissionRules,
		Log:         log,
	})
	chatSvc := chatsvc.New(chatsvc.Options{
		PermissionMemory:    permissionMemory,
		PRChanged:           reviewRefresher.RequestSessionRefresh,
		Store:               store,
		Sessions:            store,
		Renders:             attachmentstore.New(cfg.DataDir),
		DataDir:             cfg.DataDir,
		ReconcileOutputType: lcStack.LCM.ReconcileSessionOutputType,
		HibernationEnabled:  settingsSvc.ChatHibernationEnabled,
		VersionRefresh: func() (time.Duration, bool) {
			return cfg.VersionRefreshIdle, cfg.VersionRefresh && settingsSvc.VersionRefreshEnabled(ctx)
		},
		AppRunID: cfg.AppRunID,
		StopProviderHost: func(ctx context.Context, id domain.SessionID) error {
			return persistenthost.Shutdown(ctx, cfg.DataDir, string(id))
		},
		// Adapts the store's own snapshot type, so the chat service never has to
		// import the storage layer.
		Reader: chatsvc.SnapshotReaderFunc(func(ctx context.Context, conversationID string) (chatsvc.ConversationRows, error) {
			rows, err := store.LoadConversationSnapshot(ctx, conversationID)
			if err != nil {
				return chatsvc.ConversationRows{}, err
			}
			return chatsvc.ConversationRows{
				Conversation:                     rows.Conversation,
				ActiveBranch:                     rows.ActiveBranch,
				EditFloorSequence:                rows.EditFloorSequence,
				NativeForkAvailableAfterSequence: rows.NativeForkAvailableAfterSequence,
				Turns:                            rows.Turns,
				Messages:                         rows.Messages,
				Activities:                       rows.Activities,
				BranchPoints:                     rows.BranchPoints,
				BranchedFromEarlierMessage:       rows.BranchedFromEarlierMessage,
				BatchedDeliveries:                rows.BatchedDeliveries,
			}, nil
		}),
		PageReader: chatsvc.SnapshotPageReaderFunc(func(ctx context.Context, conversationID string, beforeSequence, afterSequence, limit int64) (chatsvc.ConversationRows, error) {
			rows, err := store.LoadConversationSnapshotRange(ctx, conversationID, beforeSequence, afterSequence, limit)
			if err != nil {
				return chatsvc.ConversationRows{}, err
			}
			return chatsvc.ConversationRows{
				Conversation:                     rows.Conversation,
				ActiveBranch:                     rows.ActiveBranch,
				EditFloorSequence:                rows.EditFloorSequence,
				NativeForkAvailableAfterSequence: rows.NativeForkAvailableAfterSequence,
				Turns:                            rows.Turns,
				Messages:                         rows.Messages,
				Activities:                       rows.Activities,
				BranchPoints:                     rows.BranchPoints,
				BranchedFromEarlierMessage:       rows.BranchedFromEarlierMessage,
				BatchedDeliveries:                rows.BatchedDeliveries,
				OldestSequence:                   rows.OldestSequence,
				HasMoreBefore:                    rows.HasMoreBefore,
				AfterSequence:                    rows.AfterSequence,
			}, nil
		}),
		Drivers: chatDrivers,
		// The LCM satisfies ActivityRecorder directly: a chat turn is a pure
		// lifecycle reduction, same as a hook signal from a terminal session.
		Activity: lcStack.LCM,
		Log:      log,
		NewID:    uuid.NewString,
		OnAccountChanged: func(sessionID domain.SessionID, generation string, harness domain.AgentHarness) {
			recheckSessionAccount(sessionID, harness)
			if harness != domain.HarnessCodex || agentSvc == nil || agentSvc.CodexAccountSwitchInProgress() {
				return
			}
			rec, ok, readErr := store.GetSession(ctx, sessionID)
			if readErr == nil && ok && rec.Harness == domain.HarnessCodex && rec.Metadata.ControllerGeneration == generation {
				agentSvc.InvalidateCodexAccountAuthentication()
			}
		},
		RecheckAccount: recheckSessionAccount,
		OnCodexCapacityChanged: func(sessionID domain.SessionID, generation string, observation ports.CodexCapacityObservation) {
			if agentSvc == nil || agentSvc.CodexAccountSwitchInProgress() {
				return
			}
			rec, ok, readErr := store.GetSession(ctx, sessionID)
			if readErr != nil || !ok || rec.Harness != domain.HarnessCodex || rec.Metadata.ControllerGeneration != generation {
				return
			}
			agentSvc.ObserveActiveCodexAccountCapacity(observation)
		},
		// Sync ChatUI's model choice, including clearing its override, before a
		// later TUI rebuild reads the session metadata.
		OnModelChanged: func(sessionID domain.SessionID, model string) {
			if sessMgr == nil {
				return
			}
			if err := sessMgr.PersistChatModel(ctx, sessionID, model); err != nil {
				log.Warn("persist ChatUI model on session failed; a TUI rebuild may resume with a different model",
					"sessionID", sessionID, "model", model, "error", err)
			}
		},
	})
	chatSvc.SetRenderCheck(renderViaDesktop(browserBroker, "__render-check"))
	chatSvc.SetRenderMeasure(renderViaDesktop(browserBroker, "__render-measure"))

	if err := chatSvc.InitializeSideChats(ctx); err != nil {
		log.Warn("side chat initialization failed", "error", err)
	}
	codexModelPlugin := codexagent.New()
	codexModelDriver := codexappserver.New(codexModelPlugin, log)
	modelDiscoverer := modelcatalog.Discoverer{
		CodexModels: func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatModel, error) {
			return codexModelDriver.DiscoverModels(listCtx, request.WorkingDir, request.Env)
		},
		ACPOptions: map[string]modelcatalog.ACPOptionListFunc{
			"cline": func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return chatdriveracp.DiscoverConfigOptions(listCtx, chatdriveracp.Launch{
					Command: request.Binary,
					Args:    []string{"--acp"},
					Env:     request.Env,
				}, request.WorkingDir, log)
			},
			"deepseek-harness": func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return chatdriveracp.DiscoverConfigOptions(listCtx, chatdriveracp.Launch{
					Command: request.Binary,
					Args:    []string{"--profile", "acp"},
					Env:     request.Env,
				}, request.WorkingDir, log)
			},
			"devin": func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return chatdriveracp.DiscoverConfigOptions(listCtx, chatdriveracp.Launch{
					Command: request.Binary,
					Args:    []string{"acp"},
					Env:     request.Env,
				}, request.WorkingDir, log)
			},
			"hermes": func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.ChatConfigOption, error) {
				return chatdriveracp.DiscoverConfigOptionsForHarness(listCtx, chatdriveracp.Launch{
					Command: request.Binary,
					Args:    []string{"acp"},
					Env:     request.Env,
				}, request.WorkingDir, domain.HarnessHermes, log)
			},
		},
		// Claude's model IDs are provider-specific — first-party aliases,
		// Bedrock ARNs-in-miniature, Vertex @-versions — so the list has to come
		// from whichever provider is configured. On failure, the service retains
		// the matching persisted catalog instead of inventing model aliases.
		ClaudeModels: func(listCtx context.Context, request ports.AgentModelDiscoveryRequest) ([]ports.AgentModelInfo, error) {
			return claudecodeagent.ProviderModels(listCtx, request.Binary, request.WorkingDir, request.Env)
		},
		ClaudeFingerprint: func(fingerprintCtx context.Context, request ports.AgentModelDiscoveryRequest) string {
			return claudecodeagent.ProviderCatalogFingerprint(fingerprintCtx, request.Binary, request.WorkingDir, request.Env)
		},
	}
	// Build the multi-tracker dispatching to both GitHub and GitLab once,
	// shared between the session service and the intake observer below.
	// Env-configured tokens are validated eagerly here; CLI credential probing
	// (`gh auth token`) stays lazy inside the multi-tracker so boot is not
	// blocked. May be nil (no usable credentials) — the session service's
	// nil-guard and the intake resolver's backoff both tolerate that
	// (issue #2685).
	tracker := newMultiTracker(cfg.GitLab, log)
	codexPlugin := codexagent.New()
	codexHome, err := codexPlugin.NativeSessionConfigDir(ctx, nil)
	if err != nil {
		stop()
		lcStack.Stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return fmt.Errorf("resolve device-global Codex home: %w", err)
	}
	codexOperationGate := codexops.NewGate()
	agentDeps := agentsvc.Deps{
		DataDir: cfg.DataDir,
		Cache:   store, Discoverer: modelDiscoverer, Sessions: store, Context: ctx, Logger: log,
		ModelDiscoveryDir:      filepath.Join(cfg.DataDir, "model-discovery"),
		CodexAccountRoot:       filepath.Join(cfg.StateDir, "harnesses", "codex", "accounts"),
		CodexPendingRoot:       filepath.Join(cfg.StateDir, "harnesses", "codex", "pending-accounts"),
		CodexSwitchStagingRoot: filepath.Join(cfg.StateDir, "harnesses", "codex", "switch-staging"),
		CodexGlobalHome:        codexHome,
		CodexAccountSwitches:   store,
		CodexAccounts: codexappserver.NewAccountFactoryWithResolver(func(resolveCtx context.Context) (string, error) {
			return codexagent.New().ResolveBinary(resolveCtx)
		}, log),
		CodexOperationGate: codexOperationGate,
		ModelGate:          claudeModelGate,
	}
	// Minimum Claude Code versions the API has reported per model persist
	// across restarts so a model stays marked unavailable until the CLI updates.
	claudecodeagent.ConfigureModelVersionRequirements(
		filepath.Join(cfg.StateDir, "harnesses", "claude-code", "model-versions.json"))
	agentSvc = agentsvc.NewWithDeps(agentDeps)

	persistentHostsReconciled := make(chan struct{})
	reviewerChatsRecovered := make(chan struct{})
	reviewers, err := reviewer.NewResolver()
	if err != nil {
		stop()
		lcStack.Stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return fmt.Errorf("reviewer resolver: %w", err)
	}
	sessionSvc, reviewSvc, wiredSessMgr, err := startSession(ctx, cfg, runtimeAdapter, store, lcStack.LCM, lcStack.ArtifactVersions, messenger, telemetrySink, notificationWriter, agents, agentSvc, managedPreview, browserLifecycle, browserAuthority, chatLauncher{svc: chatSvc, persistentHostReconcileDone: persistentHostsReconciled}, reviewerChatsRecovered, settingsSvc, tracker, codexOperationGate, reviewers, reviewRefresher, log)
	if err != nil {
		stop()
		lcStack.Stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return fmt.Errorf("wire session service: %w", err)
	}
	if binder, ok := wiredSessMgr.(projectPermissionBinder); ok {
		binder.SetProjectPermissionApplier(permissionMemory)
	}
	sessionSvc.SetChatProviderPreserver(chatSvc.PreservesProviderOnRestart)
	assistantSvc := assistantsvc.New(assistantsvc.Deps{
		Store: store, Sessions: assistantSessions{sessionSvc}, Stand: standSvc, Limits: assistantLimits{readings: store, now: time.Now},
		Logf: func(format string, args ...any) { log.Warn(fmt.Sprintf(format, args...)) },
	})
	if err := assistantSvc.Load(ctx); err != nil {
		log.Warn("assistant: read settings", "err", err)
	}
	standSvc.SetAssistant(assistantSvc)
	chatSvc.SetSwitchGuard(func(ctx context.Context, id domain.SessionID) error {
		rec, ok, err := store.GetSession(ctx, id)
		if err == nil && ok && rec.ClosedToolset {
			return apierr.Conflict("ASSISTANT_STAYS_ON_CLAUDE", "The assistant stays on Claude Code: its limits belong to that one harness", nil)
		}
		return nil
	})
	// What a closed-toolset session reports it can use is checked against the
	// allowlist on every start, resume and turn. Off the reader goroutine: ending
	// the session waits for that goroutine.
	chatdriveracp.SetToolsetReporter(func(id domain.SessionID, tools, servers []string) {
		go assistantSvc.ToolsetReport(context.WithoutCancel(ctx), id, tools, servers)
	})
	if binder, ok := wiredSessMgr.(assistantHooksBinder); ok {
		binder.SetAssistantHooks(assistantSvc)
	}
	standSvc.Bind(sessionSvc)
	memoryReader := usagesvc.NewMemoryReader(usagesvc.MemoryReaderDeps{
		Store: store, Runtime: runtimeAdapter, Reviewers: store, CacheTTL: 2 * time.Second,
		ChatHostPID: func(id domain.SessionID) (int, bool) {
			return persistenthost.HostPID(cfg.DataDir, string(id))
		},
		// The desktop shell spawns an app-owned daemon, so its parent is
		// the Electron main process and that tree is the rest of AO. Once
		// Electron dies the daemon is reparented to init, whose tree is the
		// whole host, so PID 1 is never a root.
		AppRootPIDs: func() []int {
			roots := []int{os.Getpid()}
			if p := os.Getppid(); p > 1 && os.Getenv("AO_OWNER") == "app" {
				roots = append(roots, p)
			}
			// The tmux server behind AO's sessions detaches and reparents to
			// init, so it is a descendant of neither of the above.
			if pid, ok := runtimeAdapter.ServerPID(context.Background()); ok {
				roots = append(roots, pid)
			}
			return roots
		},
	})
	sessMgr = wiredSessMgr
	if switcher, ok := wiredSessMgr.(chatsvc.TerminalProviderSwitcher); ok {
		chatSvc.SetTerminalProviderSwitcher(switcher)
	}
	agentAccountSvc = newAgentAccounts(cfg, store, codexHome, agentDeps.CodexAccounts, log)
	agentAccountSvc.SetLimitLog(store)
	go agentAccountSvc.KeepReadingLimits(ctx, time.Minute)
	chatSvc.SetUsageLimitAccounts(agentAccountSvc)
	if wired, ok := sessMgr.(interface {
		SetAgentAccounts(ports.AgentAccountLaunchEnv)
	}); ok {
		wired.SetAgentAccounts(agentAccountSvc)
	}
	if stopper, ok := sessMgr.(interface {
		ExitAgentsOnAccount(context.Context, string) error
	}); ok {
		agentAccountSvc.SetAgentStopper(stopper.ExitAgentsOnAccount)
	}
	sessionSvc.SetComputerLoginCheck(agentAccountSvc.RunsOnComputerLogin)
	// A chat refused its credentials keeps asking for a sign-in until a reading
	// of its own account finds the login working again, however it came back.
	agentAccountSvc.SetLoginConfirmed(func(account domain.AgentAccount, at time.Time) {
		go func() {
			waiting, err := store.ConversationsAwaitingLogin(ctx)
			if err != nil {
				log.Warn("list chats awaiting sign-in", "error", err)
				return
			}
			for _, conversation := range waiting {
				id, err := agentAccountSvc.SessionAccountID(ctx, conversation.SessionID, conversation.Harness)
				if err != nil || id != account.ID {
					continue
				}
				if _, err := store.ConfirmConversationLogin(ctx, conversation.ConversationID, at, time.Now().UTC()); err != nil {
					log.Warn("clear chat sign-in demand", "conversation", conversation.ConversationID, "error", err)
				}
			}
		}()
	})
	if agentSvc != nil {
		agentSvc.SetSavedDefaultSignIn(agentAccountSvc.DefaultSignIn)
		agentSvc.SetSavedDefaultLaunchEnv(agentAccountSvc.DefaultLaunchEnv)
		agentAccountSvc.SetDefaultChanged(func(p domain.AgentAccountProvider) {
			harness := map[domain.AgentAccountProvider]domain.AgentHarness{
				domain.AgentAccountProviderClaude: domain.HarnessClaudeCode,
				domain.AgentAccountProviderCodex:  domain.HarnessCodex,
			}[p]
			if harness != "" {
				agentSvc.InvalidateAgentAuthentication(string(harness))
			}
		})
		agentSvc.WarmModelCatalogs(ctx)
	}
	if runner, ok := sessMgr.(interface {
		RunPromptSuggestionTask(context.Context, domain.SessionID, string, string, string) (string, error)
	}); ok {
		chatSvc.SetPromptSuggestionRunner(func(requestCtx context.Context, id domain.SessionID, turnID, systemPrompt, prompt string) (string, error) {
			taskCtx, cancel := context.WithCancel(requestCtx)
			stopOnShutdown := context.AfterFunc(ctx, cancel)
			defer stopOnShutdown()
			defer cancel()
			return runner.RunPromptSuggestionTask(taskCtx, id, turnID, systemPrompt, prompt)
		})
	}
	if fenced, ok := sessMgr.(interface{ SetPersistentHostReconcileDone(<-chan struct{}) }); ok {
		fenced.SetPersistentHostReconcileDone(persistentHostsReconciled)
	}
	if wake, ok := sessMgr.(interface {
		WakeHibernatedChat(context.Context, domain.SessionID) error
	}); ok {
		chatSvc.SetWakeCallback(func(requestCtx context.Context, id domain.SessionID) error {
			wakeCtx, cancel := context.WithCancel(requestCtx)
			stopOnShutdown := context.AfterFunc(ctx, cancel)
			defer stopOnShutdown()
			defer cancel()
			return wake.WakeHibernatedChat(wakeCtx, id)
		})
	}
	if tunable, ok := sessMgr.(interface {
		SetModelCatalog(interface {
			Models(context.Context, string, string, bool) (ports.AgentModelCatalog, error)
		})
	}); ok {
		tunable.SetModelCatalog(agentSvc)
	}

	// servers isn't clobbered. See preview_wiring.go (issue #4500).
	wireManagedPreviewExit(managedPreview, sessionSvc, log)
	sessMgr.SetTerminalInputGate(termMgr)
	sessionImportSvc := sessionimport.New(store, cfg.DataDir, chatDrivers.SupportsChat)
	sessMgr.SetImportArchiveRefresher(sessionImportSvc)
	lifecycleMessenger.Bind(sessionLifecycleMessenger{sessMgr})
	lcStack.LCM.SetCompletionTerminator(sessMgr)
	// Lifecycle reactions deliberately do not hold Session Manager's input
	// lease: they reach the agent through sessMgr.Send, which leases its own
	// pane writes. Holding it here deadlocked every reaction to a hibernated
	// Chat session, because waking it waits for admitted input to drain.
	lcStack.LCM.SetSessionOperationGate(sessMgr)
	termMgr.SetSessionInputLease(sessMgr)
	githubRepos := newGitHubRepoResolver(log)
	if githubRepos != nil {
		sessionSvc.SetGitHubRepositoryResolver(githubRepos)
	}
	projectSvc := projectsvc.NewWithDeps(projectsvc.Deps{Store: store, Sessions: sessionSvc, DefaultHarness: domain.AgentHarness(cfg.Agent), Telemetry: telemetrySink, Milestones: installMilestones(cfg), Logger: log, GitHubRepos: githubRepos})
	go projectSvc.WarmCanonicalRepos(ctx)
	reportSessions, ok := sessMgr.(reportSemanticSession)
	if !ok {
		return errors.New("wire report delivery: session manager lacks semantic send support")
	}
	var reportCoordinator *reportsvc.Coordinator
	reportSvc := reportsvc.New(reportsvc.Deps{Store: store, Artifacts: chatSvc, OnCreated: func(domain.ReportRecord) {
		if reportCoordinator != nil {
			reportCoordinator.Wake()
		}
	}})
	reportCoordinator = reportsvc.NewCoordinator(reportsvc.CoordinatorDeps{
		Store:    store,
		Delivery: reportSemanticDelivery{chat: chatSvc, sessions: reportSessions, store: store},
	})
	chatSvc.SetReportCoordinator(reportCoordinator)
	// A worker that ends a turn without running `ao report` gets one automatic
	// report to its orchestrator, for Chat and terminal workers alike.
	missingReports := reportsvc.NewMissingReportFallback(reportsvc.MissingReportDeps{
		Store: store, Reports: reportSvc, Turns: chatSvc, Sessions: store, Busy: chatSvc, Logger: log,
	})
	lcStack.LCM.SetTurnObserver(missingReports)
	// A worker whose agent exited without anyone stopping it (Ayo restarted under
	// it, or it crashed) is resumed, and a worker that sits idle or exited with
	// unfinished work and no report gets one automatic report. It reuses the
	// missing-report fallback and the resume-agent path.
	agentResumer, ok := sessMgr.(interface {
		ResumeAgentWithMode(context.Context, domain.SessionID) (sessionmanager.RestoreResult, error)
	})
	if !ok {
		return errors.New("wire worker keeper: session manager lacks agent resume support")
	}
	workerKeeper := workerkeeper.New(workerkeeper.Deps{
		Store: store, Reports: missingReports, Busy: chatSvc, Stagger: workerkeeper.DefaultStagger, Logger: log,
		Resume: func(ctx context.Context, id domain.SessionID) error {
			_, err := agentResumer.ResumeAgentWithMode(ctx, id)
			return err
		},
		Send: func(ctx context.Context, id domain.SessionID, message string) error {
			return sessMgr.Send(ctx, id, message, nil)
		},
	})
	// A turn that stops on the provider's usage limit is followed up exactly once:
	// the orchestrator is told, the person gets one notification per account and
	// window, and the session is continued after the reset (staggered and capped).
	var limitMover usagelimit.SessionMover
	if mover, ok := sessMgr.(interface {
		StartAccountTransition(context.Context, domain.SessionID, string, domain.SessionInterfaceTransitionPolicy) (domain.SessionInterfaceTransition, error)
	}); ok {
		limitMover = usageLimitMover{move: mover.StartAccountTransition}
	}
	// A reviewer's Chat can stop on the limit too: its passes are paused, continued
	// after the reset, and moved with the sessions when the owner switches account.
	var reviewerLimits usagelimit.Reviewers
	if control, ok := reviewSvc.(reviewerLimitControl); ok {
		reviewerLimits = usageLimitReviewers{reviews: control}
		control.SetReviewerAccountEnv(agentAccountSvc.SessionLaunchEnvWith)
	}
	usageLimitSvc := usagelimit.New(usagelimit.Deps{
		Store:     store,
		Settings:  settingsSvc,
		Accounts:  usageLimitAccounts{lookup: agentAccountSvc.SessionAccountID, defaultAccount: agentAccountSvc.DefaultAccountID},
		Reviewers: reviewerLimits,
		Headroom:  agentAccountSvc,
		Lister:    agentAccountSvc,
		Mover:     limitMover,
		Notifier:  notificationWriter,
		Reporter:  usageLimitReporter{reports: reportSvc},
		Sender:    usageLimitSender{sessions: reportSessions},
		Logger:    log,
	})
	standSvc.SetUsagePrompts(usageLimitSvc)
	// A session moved to another account while stopped on the old account's
	// usage limit continues at once on the new one.
	if hooked, ok := sessMgr.(interface {
		SetAccountMovedHook(func(context.Context, domain.SessionInterfaceTransition))
	}); ok {
		hooked.SetAccountMovedHook(func(hookCtx context.Context, t domain.SessionInterfaceTransition) {
			if _, err := usageLimitSvc.ResumeAfterAccountMove(hookCtx, t.SessionID, t.TargetAccountID); err != nil {
				log.Warn("continue session after account move", "session", t.SessionID, "err", err)
			}
		})
	}
	chatSvc.SetUsageLimitResumeIntent(func(intentCtx context.Context, turnID string, retryArmed bool) {
		reason := domain.UsageLimitOffCancelled
		if retryArmed {
			reason = domain.UsageLimitOffRetryArmed
		}
		if _, err := store.SkipUsageLimitStop(intentCtx, turnID, reason); err != nil {
			log.Warn("record usage-limit resume choice", "turn", turnID, "err", err)
		}
	})
	chatSvc.SetHumanReplyObserver(orchestratorWaiting)

	// Autopilot keeps a session on one task until it is verifiably done, answers
	// the permission requests of the sessions it covers by policy, and never
	// waits on the user. It hears every turn that ends and every approval that
	// is raised, and takes an orchestrator's declared wait instead of notifying.
	autopilotDelivery := reportSemanticDelivery{chat: chatSvc, sessions: reportSessions, store: store}
	// What Autopilot learns about how the owner decides stays under the data dir.
	autopilotLearning := newAutopilotLearning(cfg.DataDir, store, log)
	var autopilotAdvice autopilot.Advisor
	var autopilotLearningAPI controllers.AutopilotLearningService
	if autopilotLearning != nil {
		autopilotAdvice = autopilotAdvisor{svc: autopilotLearning}
		autopilotLearningAPI = autopilotLearning
		orchestratorWaiting.SetAnswerRecorder(autopilotLearning)
		standSvc.SetLearner(autopilotLearning)
		assistantSvc.SetDecisions(assistantDecisions{svc: autopilotLearning})
		chatSvc.SetInputAnswerRecorder(autopilotLearning)
	}
	autopilotSvc := autopilot.New(autopilot.Deps{
		Advisor:         autopilotAdvice,
		ParkDigestEvery: autopilotParkDigestEvery,
		Store:           store,
		Messenger:       autopilotMessenger{sessions: sessionSvc},
		Interrupter:     autopilotDelivery,
		Notifier:        notificationWriter,
		Progress:        autopilot.GitProgress{},
		Approvals:       chatSvc,
		Logger:          log,
		UsageLimited:    autopilotUsageLimited(store, time.Now),
	})
	autopilotRef.Store(autopilotSvc)
	orchestratorWaiting.SetAutopilot(autopilotSvc)
	if autopilotLearning != nil {
		usageLimitSvc.SetAutopilotPolicy(usageLimitProfile{ap: autopilotSvc, learn: autopilotLearning})
	}
	chatSvc.SetApprovalObserver(autopilotApprovals{svc: autopilotSvc})
	lcStack.LCM.AddTurnEndObserver(autopilotSvc)
	go func() {
		autopilotSvc.RunMaintenance(ctx)
	}()
	reportDeliveryDone := reportCoordinator.Start(ctx)
	defer func() {
		stop()
		guard.Wait("report delivery", limits.Step, reportDeliveryDone)
	}()
	lcStack.trackerDone = startTrackerIntake(ctx, cfg, store, sessionSvc, tracker, log)

	hostCommands := systemexec.New(cfg.DataDir)
	systemChecks := systemcheck.NewWithCommandRunner(agentSvc, hostCommands, hostCommands)
	privateNPMPrefixes := map[systeminstall.Target]string{}
	if prefix, err := opencode.V2NPMPrefix(); err == nil {
		privateNPMPrefixes[systeminstall.TargetOpencodeV2] = prefix
	}
	privateInstallerHomes := map[systeminstall.Target]string{}
	if home, err := opencode.V2InstallerHome(); err == nil {
		privateInstallerHomes[systeminstall.TargetOpencodeV2] = home
	}
	systemInstall := systeminstall.NewWithDeps(hostCommands, hostCommands, systeminstall.Deps{
		JobStore:                  store,
		Verifier:                  systeminstall.NewVerifier(agents, hostCommands),
		Sessions:                  store,
		Reviewers:                 store,
		DisableUpdateChecks:       !cfg.HarnessUpdateChecks,
		DisableUpdateWhileRunning: !cfg.UpdateWhileRunning,
		UpdateWhenIdle:            cfg.UpdateWhenIdle,
		ManagedRoot:               managedHarnessRoot(cfg),
		Releases:                  store,
		PrivateNPMPrefixes:        privateNPMPrefixes,
		PrivateInstallerHomes:     privateInstallerHomes,
	})
	if err := systemInstall.Recover(ctx); err != nil {
		stop()
		lcStack.Stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return fmt.Errorf("recover harness install jobs: %w", err)
	}
	sessMgr.SetHarnessUseGate(systemInstall)
	systemInstall.SetHarnessUpdateObserver(sessMgr)
	systemInstall.SetIdleUpdateCoordinator(sessMgr)
	// Harness resolvers prefer AO's managed launchers once an update created them.
	binaryutil.SetManagedBinDir(systemInstall.ManagedBinDir())
	binaryCaches := []harnessBinaryCache{
		resolverBinaryCache{agents: agents},
		chatDrivers,
		reviewers,
		pluginBinaryCache{harness: domain.HarnessCodex, plugin: codexModelPlugin},
	}
	systemInstall.SetBinaryInvalidator(func(target systeminstall.Target) {
		if harness, ok := installedAgentHarness(target); ok {
			invalidateHarnessBinary(agentSvc, harness, binaryCaches...)
		}
	})
	// Cua Driver installs to ~/.local/bin or %LOCALAPPDATA%, which a
	// desktop-launched daemon's PATH rarely includes.
	cuaDriver := cuadriver.New()
	systemInstall.SetSystemTargetResolver(systeminstall.TargetCuaDriver, cuaDriver.Locate)
	computerUse := computeruse.New(cuaDriver, cfg.DataDir)
	// Computer-use calls run only while "Let agents use this computer" is on,
	// and it turns on only with Cua Driver installed.
	computerUse.SetEnabled(settingsSvc.ComputerUseEnabled)
	settingsSvc.SetCuaDriverInstalled(computerUse.Installed)
	systemInstall.SetTelemetry(telemetrySink)
	sessMgr.SetVersionTelemetry(telemetrySink)
	// "Let agents use this computer" gives new chat sessions the computer-use tools.
	sessMgr.SetComputerUseEnabled(settingsSvc.ComputerUseEnabled)
	sessMgr.SetVersionRefreshPolicy(func() sessionmanager.VersionRefreshPolicy {
		return versionRefreshPolicy(ctx, cfg, settingsSvc)
	})
	chatSvc.SetVersionSwitchObserver(sessMgr.ObserveChatVersionSwitch)
	systemInstall.SetOnSucceeded(func(target systeminstall.Target) {
		harness, ok := installedAgentHarness(target)
		if !ok {
			return
		}
		invalidateHarnessBinary(agentSvc, harness, binaryCaches...)
		agentSvc.RecheckAgent(harness)
	})

	// Connect Mobile: the bridge service needs the LAN listener, but the LAN
	// listener needs the built router's handler, which only exists once srv is
	// constructed — and srv's router mounts the mobile controller, which needs
	// the bridge service. Break the cycle with late binding: build bs with LAN
	// left nil, hand its controller into NewWithDeps, then once srv exists,
	// build the LAN listener over srv.Handler() and assign it onto bs.LAN.
	bs := &controllers.BridgeService{
		ConfigPath:  mobilebridge.Path(cfg.DataDir),
		DefaultPort: mobilebridge.DefaultPort,
	}
	// HostID is assigned below, once the identity file has been read.
	mc := &controllers.MobileController{Bridge: bs}
	browserService := browsersvc.New(sessionSvc, browserBroker, browserAuthority)
	var browserChrome controllers.BrowserChromeService
	if chrome != nil {
		browserService.UseChrome(chrome.broker, chrome.targets, log)
		browserChrome = chrome
	}
	browserLive := httpd.NewBrowserLiveHub(browserStreamBroker, sessionSvc, func() bool {
		state, err := mobilebridge.Load(bs.ConfigPath)
		return err == nil && state.Enabled && state.BrowserRemoteAccess
	}, log)
	bs.OnBrowserRemoteAccessDisabled = browserLive.CloseAll

	// Standalone shell terminals: user-opened shells with no agent session
	// behind them. They reuse the same runtime adapter (and therefore the same
	// terminal mux) as session panes, but keep their own ids, storage, and
	// lifetime — see internal/service/shellterm.
	shellTermSvc := startShellTerminals(ctx, cfg, runtimeAdapter, store, projectSvc, sessionSvc, log)
	configureShellTerminalElevation(shellTermSvc, termMgr, elevationSecret)
	// Managed preview servers run in PTYs so the Live tab can attach a terminal.
	managedPreview.SetTerminals(previewTerminals{terminals: shellTermSvc, runtime: runtimeAdapter})
	reapAbandonedPreviewTerminals(ctx, shellTermSvc, log)
	// Every worktree inherits the launch.json in its project's main checkout.
	managedPreview.SetProjectRoot(managedPreviewProjectRoot(sessionSvc, projectSvc, log))
	staging, err := newStagingService(cfg.DataDir, managedPreview, sessionSvc, projectSvc, projectRepoResolver{store: store})
	if err != nil {
		return err
	}
	liveServers := newLiveServerService(liveServerDeps{dataDir: cfg.DataDir, managed: managedPreview, sessions: sessionSvc, projects: projectSvc, runtime: runtimeAdapter, stagingCheck: staging.Eligible, stagingRestart: staging.Restart})
	// Agents started by hand in a shell give its tab their logo and status.
	if rt, ok := runtimeAdapter.(shellagent.Runtime); ok {
		shellAgents := shellagent.NewManager(ctx, rt, agents, log)
		shellTermSvc.SetAgentTracker(ctx, shellAgents)
		termMgr.SetShellAgents(shellAgents)
	}
	// Titles are followed whether or not any terminal UI is open.
	if rt, ok := runtimeAdapter.(ports.TerminalTitleWatcher); ok {
		go terminaltitle.NewManager(rt, store, cfg.AppRunID, log).Run(ctx)
	}
	systemChecks.SetGitHubAuthTerminalOpener(shellTermSvc)
	agentAuthSvc := agentauth.NewWithAgentResolver(hostCommands, agentSvc, shellTermSvc, cfg.DataDir)
	defer guard.Step("agent auth close", limits.Step, agentAuthSvc.Close)
	agentSvc.SetCodexAccountLoginTerminalOpener(shellTermSvc)
	agentAccountSvc.SetTerminals(shellTermSvc)
	// Late-bound so Kill/Cleanup close a session's scoped shells before its
	// worktree is torn down (shellTermSvc cannot exist before sessMgr does; see
	// SetShellTerminalCloser).
	sessMgr.SetShellTerminalCloser(shellTermSvc)
	var (
		usageCollector *usagesvc.Collector
		usagePipeline  *usagepipeline.Pipeline
		usagePricing   *usagePricingRuntime
		// usageHooks stays a true nil interface while usage collection is off.
		usageHooks     controllers.UsageHookRecorder
		usageHookQueue *usagesvc.HookQueue
	)
	if pricingRuntime, pricingErr := newUsagePricingRuntime(usagePricingRuntimeConfig{
		DataDir: cfg.DataDir,
		Store:   store,
		Logger:  log,
	}); pricingErr != nil {
		log.Warn("usage pricing disabled", "err", pricingErr)
	} else {
		usagePricing = pricingRuntime
		if pricingErr := pricingRuntime.Start(ctx); pricingErr != nil {
			log.Warn("usage pricing startup failed; continuing without catalog enrichment", "err", pricingErr)
		}
		defer func() {
			stop()
			guard.Step("usage pricing", limits.Step, usagePricing.Wait)
		}()
	}
	if roots, rootsErr := usagesvc.DefaultSourceRoots(ctx, cfg.DataDir); rootsErr != nil {
		log.Warn("usage collection disabled", "err", rootsErr)
	} else {
		usageCollector = usagesvc.NewCollector(store, roots, func(reconcile bool) {
			if usagePipeline == nil {
				return
			}
			if reconcile {
				usagePipeline.NotifySourcesChanged()
			} else {
				usagePipeline.NotifyInventoryChanged()
			}
		})
		if usagePricing != nil {
			usageCollector.OnRouteResolved(usagePricing.RepairLegacyAttribution)
		}
		ingestorConfig := usagepipeline.IngestorConfig{}
		if usagePricing != nil {
			ingestorConfig.Pricing = usagePricing.Manager()
			ingestorConfig.OnPricingError = func(err error) {
				log.Warn("usage event pricing failed", "err", err)
			}
			ingestorConfig.RequestAttributionRepair = usagePricing.RepairLegacyAttribution
		}
		ingestor := usagepipeline.NewIngestor(store, ingestorConfig)
		usagePipeline = usagepipeline.NewPipeline(store, ingestor, usagePipelineWatchRoots(roots), usagepipeline.CoordinatorConfig{
			Logger:     log,
			Initialize: usageCollector.BackfillActive,
			WatchRoots: func(watchCtx context.Context) ([]string, error) {
				qwenRoots, err := usageCollector.QwenWatchRoots(watchCtx)
				if err != nil {
					return nil, err
				}
				return append(usagePipelineWatchRoots(roots), qwenRoots...), nil
			},
			Reconcile: func(reconcileCtx context.Context) error {
				return usageCollector.ReconcileSources(reconcileCtx, 0)
			},
			ReconcilePath: usageCollector.ReconcilePath,
		})
		// Safety-net reconcile tick. The pipeline is event-driven otherwise:
		// a silently lost fsnotify watch or a resume transcript that arrived
		// without a hook would otherwise never be re-checked. NotifySourcesChanged
		// fans into the coordinator's refresh, which reconciles sources (registering
		// continuation transcripts) and rebuilds the watch set. Survives
		// coordinator restarts because the pipeline forwards to the live instance.
		go func() {
			ticker := time.NewTicker(usageReconcileTick)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					usagePipeline.NotifySourcesChanged()
				}
			}
		}()
		// Hooks answer once the session is known; the collector's own lock (held
		// for seconds by reconcile passes) no longer holds up the agent's tool call.
		usageHookQueue = usagesvc.NewHookQueue(ctx, usageCollector, log)
		usageHooks = usageHookQueue
		// Finalizing through the queue first records the session's queued hooks.
		lcStack.LCM.SetUsageFinalizer(usageHookQueue)
		if wired, ok := sessMgr.(interface {
			SetBackgroundTaskUsage(sessionmanager.BackgroundTaskUsage)
		}); ok {
			wired.SetBackgroundTaskUsage(usageCollector)
		}
		if wired, ok := sessMgr.(interface {
			SetUsageFlusher(sessionmanager.UsageFlusher)
		}); ok {
			wired.SetUsageFlusher(usagePipeline)
		}
	}
	lcStack.scmDone = startSCMObserver(ctx, store, lcStack.LCM, sessionSvc, cfg.GitLab, reviewRefresher, log)
	var prActions prsvc.ActionManager
	prReader := newMultiSCMProvider(cfg.GitLab, log)
	prMerger := newMultiSCMMerger(cfg.GitLab, log)
	if prReader != nil && prMerger != nil {
		prActions = prsvc.NewActionService(prsvc.ActionDeps{
			Store:        store,
			Merger:       prMerger,
			Reader:       prReader,
			Resolver:     prReader,
			Writer:       store,
			MergeWriter:  store,
			ThreadWriter: store,
			Lifecycle:    lcStack.LCM,
			Logger:       log,
		})
	} else {
		log.Warn("pr action service disabled: no usable SCM provider")
	}

	// Codex switch recovery is best effort and never blocks unrelated daemon
	// startup. Its own credential gate still protects any local mutation.
	if reconcileErr := agentSvc.ReconcileCodexAccountSwitches(ctx); reconcileErr != nil {
		log.Warn("Codex account switch recovery deferred", "err", reconcileErr)
	}

	// Durable interface-transition recovery is the startup
	// safety boundary. The in-memory input fence disappeared with the previous
	// daemon; every active saga must be closed or explicitly quarantined before
	// binding a usable API, without accidentally reopening input. Runtime/worktree
	// restoration follows in the background after the listener is live.
	if reconcileErr := sessMgr.ReconcileStartupSafety(ctx); reconcileErr != nil {
		stop()
		managedPreview.Close()
		lcStack.Stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return fmt.Errorf("reconcile sessions on boot: %w", reconcileErr)
	}
	agentSvc.WarmCodexAccounts()
	automationSvc, automationDone := startAutomations(ctx, store, sessionSvc, telemetrySink, log)
	lcStack.automationDone = automationDone
	autoReview := autoreview.New(store, reviewSvc, autoreview.Config{Logger: log})
	lcStack.autoReviewDone = autoReview.Start(ctx)
	// Push-device registry: persisted phones that receive OS push notifications.
	// A load failure must not block boot — degrade to no push rather than refusing
	// to start the daemon. pushRegistry (interface) is assigned only when load
	// succeeds so a failure leaves a true nil interface (not a non-nil interface
	// wrapping a nil pointer), which the controller's nil guard relies on to
	// return 501. pushDevices keeps the concrete registry for the dispatcher.
	// deviceRoster (interface) mirrors the same nil-guard as pushRegistry: it is
	// assigned only when load succeeds, so a failed load leaves a true nil
	// interface rather than a non-nil interface wrapping a nil *DeviceRegistry
	// (which would panic on first method call). The roster controller answers
	// 503 DEVICE_REGISTRY_UNAVAILABLE in that state instead of crashing or
	// silently no-oping.
	var (
		pushRegistry controllers.PushRegistry
		pushDevices  *mobilebridge.DeviceRegistry
		deviceRoster controllers.DeviceRoster
	)
	if reg, regErr := mobilebridge.LoadRegistry(mobilebridge.PushDevicesPath(cfg.DataDir)); regErr != nil {
		log.Warn("load push device registry failed; push notifications disabled", "err", regErr)
	} else {
		pushRegistry = reg
		pushDevices = reg
		deviceRoster = reg
	}

	// Phone web app notifications (standard Web Push). The keys and the phones'
	// subscriptions live under the data dir. A failure must not block boot: the
	// routes then answer "not available" and the phone says so.
	var webPush controllers.WebPushService
	var mailAlerts *standalerts.Engine
	if wp, wpErr := webpush.Open(cfg.DataDir, webpush.Options{Subject: os.Getenv("AO_WEBPUSH_SUBJECT"), Log: log}); wpErr != nil {
		log.Warn("phone web notifications disabled", "err", wpErr)
	} else {
		// What decides that the phone is told (a new Stand item, an orchestrator
		// waiting, a parked Autopilot item) hooks onto events that already exist:
		// the Stand service's writes and the notification hub. Nothing polls.
		alerts := standalerts.New(standalerts.Config{
			Deliver: wp, Log: log, Badge: standSvc.WaitingCount,
			ProjectName: func(ctx context.Context, id domain.ProjectID) string {
				project, ok, err := store.GetProject(ctx, string(id))
				if err != nil || !ok {
					return ""
				}
				return project.DisplayName
			},
		})
		watcher := standalerts.NewStandWatcher(alerts, store)
		standSvc.SetObserver(watcher)
		// One read at start, so an item set aside until a day still announces that day.
		if items, listErr := store.ListStandItems(ctx); listErr != nil {
			log.Warn("phone notifications: read the Stand at start", "err", listErr)
		} else {
			watcher.Rehydrate(items)
		}
		go alerts.RunNotifications(ctx, notificationHub)
		webPush = standalerts.NewPhone(wp, alerts)
		mailAlerts = alerts
	}

	// Reading the owner's mail (read-only): plain code looks for an answer to a mail the
	// owner sent and offers one calm notice. It does not depend on the assistant.
	mailDeps := mailsvc.Deps{
		Store: store, Vault: mailsvc.SystemVault(), Endpoints: mailsvc.BuildEndpoints(), Notifier: mailNotifier{alerts: mailAlerts},
		Cards: mailCards{stand: standSvc, log: log}, Log: log,
	}
	// Understanding mail is off until the owner turns it on. It needs a chat that can
	// run with no tools at all; without one the switch does nothing.
	if runner, ok := wiredSessMgr.(interface {
		RunNoToolsTask(ctx context.Context, id domain.SessionID, systemPrompt, prompt string) (string, error)
	}); ok {
		mailDeps.Runner, mailDeps.Gate = noToolsRunner{sessions: runner, assistant: assistantSvc.SessionID}, assistantSvc
	}
	mailSvc := mailsvc.New(mailDeps)
	go mailSvc.Run(ctx)

	// The morning card and the weekly "old cards" proposal: plain code, no model.
	morningSvc := morningsvc.New(morningsvc.Deps{
		Store: store, Stand: standSvc, Mail: mailSvc,
		Notify: morningNotice(mailAlerts, morningsvc.CardID, func(c context.Context) bool { return standSvc.NoticeOpen(c, morningsvc.CardID) }),
		ProjectName: func(c context.Context, id domain.ProjectID) string {
			project, ok, err := store.GetProject(c, string(id))
			if err != nil || !ok {
				return ""
			}
			return project.DisplayName
		},
		Log: log,
	})
	standSvc.SetSystemAnswerer(morningSvc)
	go morningSvc.Run(ctx)
	whereWasISvc := whereamisvc.New(store, standSvc, recentSessions{svc: sessionSvc}, nil)

	// One presence tracker instance shared by APIDeps.Presence (the
	// heartbeat middleware that touches it) and APIDeps.DeviceLive (the roster
	// controller that reads it) — must be the same instance or every device
	// would silently report offline.
	presenceTracker := presence.NewTracker()

	// Stable, machine-bound host identity, served by the unauthenticated
	// GET /api/v1/identity probe. A failure here is not fatal: the probe then
	// answers 501 and the phone falls back to pairing without identity
	// verification, which is how it behaved before the probe existed.
	hostIdentity, identityErr := mobilebridge.EnsureLocalIdentity(cfg.DataDir)
	if identityErr != nil {
		log.Warn("could not establish host identity; /api/v1/identity will report unimplemented", "error", identityErr)
	}

	// Managed remote-access connector. Reap first: a daemon that died without
	// stopping its connector leaves a public tunnel to this machine running
	// with nobody watching it.
	tunnelPID := mobilebridge.TunnelPIDPath(cfg.DataDir)
	if reapErr := mobilebridge.ReapStaleTunnel(tunnelPID, mobilebridge.IsLiveCloudflared, mobilebridge.KillProcess); reapErr != nil {
		log.Warn("could not reap a stale mobile tunnel", "error", reapErr)
	}
	managedTunnel := func(res mobilebridge.CloudflaredResolution) controllers.TunnelController {
		log.Info("mobile remote access available", "cloudflared", res.Path, "source", res.Source)
		deps := mobilebridge.ManagedTunnelDeps{Binary: res.Path, PIDPath: tunnelPID, Log: log}
		// A machine a signed-in device links gets a fixed address from AO
		// Cloud; it needs the host identity that AO Cloud registered.
		if cfg.CloudControlPlaneURL != "" && hostIdentity.HostID != "" {
			deps.Fixed = mobilebridge.NewFixedTunnelSource(cfg.CloudControlPlaneURL, cfg.DataDir)
			deps.HostID = hostIdentity.HostID
		}
		return mobilebridge.NewManagedTunnel(deps)
	}
	// Looked up again whenever the bridge is enabled, so a cloudflared installed
	// since boot is picked up without restarting AO. Finding none on a machine
	// an AO account links starts AO's own pinned download, and the connector
	// starts once it lands. Any other machine waits for the desktop's Install,
	// as before fixed addresses.
	bs.ConnectorInstalling = systemInstall.CloudflaredInstalling
	bs.ResolveTunnel = func() controllers.TunnelController {
		res := mobilebridge.ResolveCloudflared(mobilebridge.LocalCloudflaredLookup(cfg.DataDir, systeminstall.PinnedCloudflared))
		if res.NeedsInstall {
			if st, err := mobilebridge.Load(bs.ConfigPath); err == nil && st.AccountTokenHash != "" {
				systemInstall.DownloadCloudflaredInBackground(bs.ConnectorInstalled)
			}
			return nil
		}
		return managedTunnel(res)
	}
	// A system cloudflared is version-checked by running it (30-120ms, up to a
	// 5s timeout), so resolve off the boot path. Status reads and anything that
	// needs a connector, such as restoring an enabled bridge, wait for this
	// lookup rather than racing it.
	bs.ResolveTunnelInBackground(func() controllers.TunnelController {
		res := mobilebridge.ResolveCloudflared(mobilebridge.LocalCloudflaredLookup(cfg.DataDir, systeminstall.PinnedCloudflared))
		if res.NeedsInstall {
			// Not fatal: the LAN and Tailscale endpoints still work, and Connect
			// Mobile behaves exactly as it did before remote access existed.
			log.Info("mobile remote access unavailable; cloudflared not installed",
				"rejectedSystemPath", res.SystemPath)
			return nil
		}
		return managedTunnel(res)
	})

	bs.HostID = hostIdentity.HostID
	// Pushes include the authoritative host identity so a phone can reject
	// same-numbered sessions on another machine. No identity means no push.
	if pushDevices != nil && hostIdentity.HostID != "" {
		dispatcher := push.NewDispatcher(notificationHub, pushDevices, push.NewExpoClient(os.Getenv("EXPO_ACCESS_TOKEN")), hostIdentity.HostID, log)
		go func() {
			dispatcher.Run(ctx)
		}()
	}
	if mobilebridge.KeepAwakeSupported() {
		ka := mobilebridge.NewKeepAwake(os.Getpid())
		ka.SetLidController(mobilebridge.NewLidAwake(os.Getpid(), os.Getenv("AO_WAKE_HELPER"), cfg.DataDir))
		bs.KeepAwake = ka
	}
	awakeHost := awakesvc.NewHost(os.Getpid(), os.Getenv("AO_WAKE_HELPER"), cfg.DataDir)
	awakeSvc, stopAwake := startAwake(ctx, store, awakeHost, awakesvc.BindingFuncs{
		Session: func(ctx context.Context, id string) (bool, error) {
			row, found, err := store.GetSession(ctx, domain.SessionID(id))
			return found && !row.IsTerminated, err
		},
		Agent:       store.HasAwakeAgentActivity,
		Interrupted: chatSvc.InterruptedAwakeAgents,
		Reconnect:   sessMgr.ReconnectAwakeAgent,
		App:         awakeHost.AppAlive,
	}, log)
	defer guard.Step("awake stop", limits.Step, stopAwake)
	var nativeSessions ports.AgentNativeSessionResolver
	if codewhaleAgent, ok := agents.Agent(domain.HarnessCodewhale); ok {
		nativeSessions, _ = codewhaleAgent.(ports.AgentNativeSessionResolver)
	}

	// Terminal hooks pass the hook process gate: a Claude process other than
	// the session's own must not replace its activity or transcript.
	hookActivity := hookprocess.New(lcStack.LCM, store, runtimeAdapter, nil, log)
	localShares := newLocalShares(cfg, bs, buildVersion, log)
	srv, err := httpd.NewWithDeps(cfg, log, termMgr, httpd.APIDeps{
		Awake:                  awakeSvc,
		Projects:               projectSvc,
		ProjectPermissionRules: permissionMemory,
		ArtifactVersions:       lcStack.ArtifactVersions,
		HostID:                 hostIdentity.HostID,
		Endpoints:              bs,
		PhoneLinks:             localShares,
		Agents:                 agentSvc,
		CodexAccounts:          agentSvc,
		AgentAccounts:          freshAccountUsage{agentAccountSvc, usagePipeline},
		UsageLimitPrompts:      usageLimitSvc,
		SystemChecks:           systemChecks,
		Installer:              systemInstall,
		ComputerUse:            computerUse,
		Sessions:               sessionSvc,
		Automations:            automationSvc,
		DesktopWorkspaces:      sessionSvc,
		PRs:                    prActions,
		Reviews:                reviewSvc,
		Notifications:          notifier,
		OrchestratorWaiting:    orchestratorWaiting,
		Stand:                  standSvc,
		Assistant:              assistantSvc,
		Mail:                   mailSvc,
		Morning:                morningSvc,
		WhereWasI:              whereWasISvc,
		Autopilot:              autopilotSvc,
		AutopilotLearning:      autopilotLearningAPI,
		Reports:                reportSvc,
		NotificationStream:     notificationHub,
		Push:                   pushRegistry,
		WebPush:                webPush,
		Presence:               presenceTracker,
		DeviceRoster:           deviceRoster,
		DeviceLive:             presenceTracker,
		Import:                 importsvc.New(importsvc.Deps{Store: store}),
		SessionImport:          sessionImportSvc,
		Directories:            fsbrowsersvc.New(),
		ShellTerminals:         shellTermSvc,
		CommandRuns:            shellTermSvc,
		CommandRunKey:          httpd.DeriveCommandRunKey(browserRuntimeToken),
		Cues:                   cuesvc.New(cuesvc.Deps{Store: store, Sessions: sessionSvc, Terminals: shellTermSvc}),
		AgentAuth:              agentAuthSvc,
		GitHub:                 newGitHubStatusService(githubpat.New(cfg.DataDir), prReader),
		Jira:                   newJiraService(cfg.DataDir, store, sessionSvc),
		Conversations:          chatSvc,
		ConversationSearch:     store,
		Settings:               settingsSvc,
		CDC:                    store,
		Events:                 cdcPipe.Broadcaster,
		Activity:               hookActivity,
		PRRefresh:              reviewRefresher,
		NativeSessions:         nativeSessions,
		UsageHooks:             usageHooks,
		UsageSummary:           freshUsageSummary{usagesvc.NewSummaryReader(store), usagePipeline},
		UsageReport:            freshUsageReport{usageReportReader(store, usagePricing), usagePipeline},
		UsageLimitHistory:      usagesvc.NewLimitHistoryReader(store),
		UsageLimitSetting:      store,
		UsagePrices:            usagePrices(usagePricing),
		SessionMemory:          memoryReader,
		SessionSteps:           lcStack.LCM,
		Telemetry:              telemetrySink,
		Mobile:                 mc,
		BrowserLive:            browserLive,
		DevImport: devimportsvc.New(devimportsvc.Deps{
			Store:         store,
			TargetDataDir: cfg.DataDir,
			OpenSource: func(ctx context.Context, dataDir string) (devimportsvc.SourceStore, error) {
				return sqlite.OpenReadOnly(ctx, dataDir)
			},
		}),
		Browser:       browserService,
		BrowserChrome: browserChrome,
		LinkPreview:   linkpreviewsvc.New(nil),
		PreviewServer: managedPreview,
		LiveServers:   liveServers,
		DiskReport: disksvc.New(ctx, disksvc.Deps{Store: store, DataDir: cfg.DataDir, Logger: log, GoCacheDir: cfg.ManagedGoCache,
			GoCacheLimitGB: func(ctx context.Context) (int, error) {
				settings, err := store.GetAppSettings(ctx)
				return settings.GoCacheLimitGB, err
			}}),
		Staging:                  staging,
		SessionCapabilities:      browserAuthority,
		ShellPreviewCapabilities: shellTermSvc,
	})
	if err != nil {
		stop()
		lcStack.Stop()
		if cdcErr := cdcPipe.Stop(); cdcErr != nil {
			log.Error("cdc pipeline shutdown", "err", cdcErr)
		}
		return err
	}
	browserLive.SetLoopbackBaseURL("http://" + srv.Addr().String())
	previewDone := preview.NewPoller(store, sessionSvc, "http://"+srv.Addr().String(), preview.PollerConfig{Logger: log}).Start(ctx)
	_ = os.Unsetenv(browserruntime.RuntimeAddressEnv)
	if ln, addr, err := browserruntime.Listen(cfg.RunFilePath); err != nil {
		log.Warn("browser runtime: listener unavailable; agent browser control disabled", "err", err)
	} else {
		if err := os.Setenv(browserruntime.RuntimeAddressEnv, addr); err != nil {
			_ = ln.Close()
			return fmt.Errorf("publish browser runtime address: %w", err)
		}
		log.Info("browser runtime: listening", "addr", addr)
		go func() {
			if err := browserBroker.Serve(ctx, ln); err != nil {
				log.Warn("browser runtime: serve stopped with error", "err", err)
			}
		}()
	}
	if chrome != nil {
		if err := chrome.serve(ctx, cfg.RunFilePath); err != nil {
			log.Warn("browser chrome: listener unavailable; Chrome mode disabled", "err", err)
		}
	}
	_ = os.Unsetenv(browserstream.RuntimeAddressEnv)
	if ln, addr, err := browserstream.Listen(cfg.RunFilePath); err != nil {
		log.Warn("browser stream: listener unavailable; mobile live browser disabled", "err", err)
	} else {
		if err := os.Setenv(browserstream.RuntimeAddressEnv, addr); err != nil {
			_ = ln.Close()
			return fmt.Errorf("publish browser stream address: %w", err)
		}
		log.Info("browser stream: listening", "addr", addr)
		go func() {
			if err := browserStreamBroker.Serve(ctx, ln); err != nil {
				log.Warn("browser stream: serve stopped with error", "err", err)
			}
		}()
	}
	var usageDone <-chan struct{}

	// Late-bind: the LAN listener shares the exact loopback router instance so
	// the LAN surface and loopback surface never drift apart.
	lan := httpd.NewMobileLAN(srv.Handler(), hostIdentity.HostID, mobilebridge.DefaultPort, log, telemetrySink)
	bs.LAN = lan

	// Restore Connect Mobile across a daemon restart: if the bridge was left
	// enabled, re-arm the listener on its last port with the same password
	// hash so an already-paired phone keeps working with no new password, and
	// (via bs.RestoreOnBoot) re-apply the secure-pairing proxy against the
	// port Start actually bound. Routed through bs, not lan directly, so the
	// proxy never gets pinned to a dead port after Start moves to a free port.
	// Saved wake ownership is restored even when Connect Mobile is off.
	// Best-effort: never blocks boot.
	if err := restoreMobileOnBoot(mobilebridge.Path(cfg.DataDir), bs); err != nil {
		log.Warn("restore mobile and awake settings on boot failed", "err", err)
	}
	go func() {
		runRemoteHostAddressPublisher(ctx, bs, cfg.CloudControlPlaneURL, log)
	}()
	// Shared localhost pages: remove what a crashed run left on Tailscale, then
	// close shares nobody uses.
	go func() {
		cleanCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		localShares.Cleanup(cleanCtx)
		cancel()
		localShares.Run(ctx)
	}()

	if usagePipeline != nil {
		usageDone = usagePipeline.Start(ctx)
	}
	// ponytail: 5s tolerates a brief frontend restart; tune if dev hot-reload trips it.
	const supervisorGrace = 5 * time.Second

	if ln, addr, err := supervisor.Listen(cfg.RunFilePath); err != nil {
		// Non-fatal: without the link the daemon still works (e.g. headless "ao start"),
		// it just will not auto-stop when a frontend dies. Do not block startup on it.
		log.Warn("supervisor: listener unavailable; frontend-death auto-stop disabled", "err", err)
	} else {
		log.Info("supervisor: listening", "addr", addr)
		sup := supervisor.New(supervisorGrace, srv.RequestShutdownAfterDesktopExit, log)
		go func() {
			if err := sup.Serve(ctx, ln); err != nil {
				log.Warn("supervisor: serve stopped with error", "err", err)
			}
		}()
	}

	var startupReconcileDone <-chan struct{}
	var usageLimitResumeDone <-chan struct{}
	runErr := srv.RunWithReady(ctx, func() {
		// Agent-readiness warming is advisory and idempotent, and request paths
		// lazily Ensure on demand. Kick it here, after the listener is live, so its
		// bounded subprocess probes no longer contend with the synchronous
		// migration and fencing reconcile that gate the port bind.
		readinessDone := agentSvc.WarmReadiness()
		if cfg.HarnessUpdateChecks {
			go func() {
				watchInstalledHarnessUpdates(ctx, readinessDone, cfg.HarnessUpdateInterval, agentSvc.EnsureInstallationReadiness, func(ctx context.Context, target systeminstall.Target, refresh bool) (systeminstall.UpdateAdvisory, error) {
					return systemInstall.UpdateAdvisory(ctx, target, refresh)
				}, log)
			}()
		}
		done := make(chan struct{})
		startupReconcileDone = done
		go func() {
			defer close(done)
			defer lcStack.StartReaperLoop()
			if reconcileErr := reconcilePersistentChatHosts(ctx, cfg.DataDir, store, cfg.AppRunID); reconcileErr != nil {
				log.Error("persistent chat host reconciliation on boot failed", "err", reconcileErr)
			}
			close(persistentHostsReconciled)
			// Reviewer-owned Chat controllers wait for persistent host reconciliation.
			// Recover them only after the listener is ready and the gate is closed, or
			// startup can deadlock before the daemon binds its port.
			if reconcileErr := reviewSvc.RecoverChatReviewers(ctx); reconcileErr != nil {
				log.Warn("reviewer chat recovery deferred", "err", reconcileErr)
			}
			close(reviewerChatsRecovered)
			if reconcileErr := sessMgr.ReconcileBackground(ctx); reconcileErr != nil {
				log.Error("background session reconciliation on boot failed", "err", reconcileErr)
			}
			if reconcileErr := lcStack.ReconcileRuntime(ctx); reconcileErr != nil {
				log.Error("background agent-process reconciliation on boot failed", "err", reconcileErr)
			}
		}()
		go func() {
			// The session operation gate skips reconciliation in progress, so
			// a slow provider reconnect must not stall hibernation of others.
			ticker := time.NewTicker(chatHibernateSweepTick)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					if !settingsSvc.ChatHibernationEnabled() {
						continue
					}
					if err := sessMgr.HibernateIdleChats(ctx); err != nil && ctx.Err() == nil {
						log.Warn("idle Chat hibernation failed", "err", err)
					}
				}
			}
		}()
		go func() {
			// Boot restore and reconciliation settle which terminated sessions
			// are coming back before this pass looks at any of them.
			select {
			case <-done:
			case <-ctx.Done():
				return
			}
			ticker := time.NewTicker(workspaceCleanupSweepTick)
			defer ticker.Stop()
			for {
				if err := sessMgr.ReconcileWorkspaceCleanup(ctx); err != nil && ctx.Err() == nil {
					log.Warn("workspace cleanup reconcile failed", "err", err)
				}
				if settings, err := settingsSvc.Get(ctx); err != nil {
					log.Warn("read session retention", "err", err)
				} else if err := sessionSvc.DeleteExpired(ctx, settings.SessionRetentionDays); err != nil && ctx.Err() == nil {
					log.Warn("delete expired sessions failed", "err", err)
				}
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
				}
			}
		}()
		resumeDone := make(chan struct{})
		usageLimitResumeDone = resumeDone
		go func() {
			defer close(resumeDone)
			var sweeps sync.WaitGroup
			defer sweeps.Wait()
			// Recovery must attach existing provider work before scheduled retries
			// inspect controller readiness. The durable opt-in survives shutdown.
			select {
			case <-done:
			case <-ctx.Done():
				return
			}
			ticker := time.NewTicker(time.Second)
			defer ticker.Stop()
			for {
				if ctx.Err() != nil {
					return
				}
				// The service bounds overlapping scans and provider attempts. A wake
				// must not stop the next tick discovering another session's deadline.
				sweeps.Go(func() {
					if err := chatSvc.ResumeUsageLimitedTurns(ctx); err != nil && ctx.Err() == nil {
						log.Warn("usage-limit auto-resume failed", "err", err)
					}
				})
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
				}
			}
		}()
		go func() {
			// Restart recovery waits for boot reconciliation, which settles which
			// agents are really gone, like the usage-limit resume.
			workerKeeper.Run(ctx, done, workerkeeper.DefaultSweepEvery)
		}()
		if reviews, ok := reviewSvc.(reviewKeeper); ok {
			go func() {
				// Reviewers have their own restart recovery and watchdog, behind
				// the same boot reconciliation.
				runReviewKeeper(ctx, done, workerkeeper.DefaultSweepEvery, reviews, reportSvc, log)
			}()
		}
		go func() {
			// Recovery first, like the scheduled retries above: a stop is only
			// continued once the session's provider work has been reattached.
			select {
			case <-done:
			case <-ctx.Done():
				return
			}
			usageLimitSvc.Run(ctx, usageLimitSweepEvery)
		}()
		go func() {
			runVersionRefreshSweep(ctx, cfg, settingsSvc, sessMgr, systemInstall, log)
		}()
	})

	// Both graceful shutdown paths (SIGTERM and POST /shutdown) funnel through
	// srv.Run returning. Desktop exit, including loss of its supervisor, requests
	// agent shutdown; daemon replacement preserves processes for the next boot.

	// Shut the background goroutines down in order: cancel the context FIRST so
	// their loops exit, then wait for them to drain. Doing this explicitly (not
	// via defer) avoids the LIFO trap where a Stop() that blocks on ctx-cancel
	// runs before the cancel: a non-signal exit path would hang otherwise.
	// stop only cancels workers; deferred stopSignals keeps a second automatic
	// SIGTERM from terminating the process while installer restoration runs.
	stop()
	// From here on the hard limit applies to everything, Run's deferred cleanups
	// included. Each wait is a named step, so an overrun is logged and skipped.
	//
	// Order matters only where a step feeds the next one. An overrun step keeps
	// running in the background, and the daemon context is already cancelled, so
	// it fails its own operations rather than starting new work. What that leaves
	// behind: a skipped wait can leave its goroutine writing while later steps
	// and the store close run. Those writes fail with a closed-store error and
	// are lost; committed rows are safe. Detaching chats never depends on an
	// earlier step finishing, so a hung earlier step cannot make a chat host exit.
	guard.Arm()
	guard.Wait("usage-limit resume", limits.Step, usageLimitResumeDone)
	guard.StepCtx("harness installer shutdown", installerShutdownTimeout, func(ctx context.Context) {
		if err := systemInstall.Close(ctx); err != nil {
			log.Error("harness installer shutdown", "err", err)
		}
	})
	guard.StepCtx("computer use shutdown", cfg.ShutdownTimeout, func(ctx context.Context) {
		if err := computerUse.Close(ctx); err != nil {
			log.Error("computer use shutdown", "err", err)
		}
	})
	guard.Wait("startup reconcile", limits.Step, startupReconcileDone)
	guard.StepCtx("session background workers", cfg.ShutdownTimeout, func(ctx context.Context) {
		if err := sessMgr.WaitBackgroundWorkers(ctx); err != nil {
			log.Error("session background worker shutdown", "err", err)
		}
	})
	guard.StepCtx("interface recovery workers", cfg.ShutdownTimeout, func(ctx context.Context) {
		if err := sessMgr.WaitAgentSwitchWorkers(ctx); err != nil {
			log.Error("interface recovery worker shutdown", "err", err)
		}
	})
	guard.StepCtx("Codex account switch workers", cfg.ShutdownTimeout, func(ctx context.Context) {
		if err := agentSvc.WaitCodexAccountSwitchWorkers(ctx); err != nil {
			log.Error("Codex account switch worker shutdown", "err", err)
		}
	})
	guard.Step("managed preview close", limits.Step, managedPreview.Close)
	guard.Wait("preview poller", limits.Step, previewDone)
	// Daemon replacement detaches providers. Desktop exit stops processes
	// while keeping the sessions and worktrees available for resume.
	chatStopTimeout := cfg.ShutdownTimeout
	stopAgents := srv.StopAgentsRequested()
	if stopAgents {
		chatStopTimeout = max(chatStopTimeout, desktopQuitChatStop)
	}
	guard.StepCtx("chat stop", chatStopTimeout, func(ctx context.Context) {
		if stopAgents {
			if err := sessMgr.StopAgentsForQuit(ctx); err != nil {
				log.Error("desktop quit agent shutdown", "err", err)
			}
			if err := chatSvc.TerminateAll(ctx); err != nil {
				log.Error("desktop quit chat shutdown", "err", err)
			}
		} else {
			chatSvc.StopAll(ctx)
		}
	})
	guard.Wait("usage pipeline", limits.Step, usageDone)
	if usageHookQueue != nil {
		// Signals already acknowledged to hooks still get recorded.
		guard.StepCtx("usage hook queue drain", usageHookDrainTimeout, func(ctx context.Context) {
			if err := usageHookQueue.Close(ctx); err != nil {
				log.Warn("usage hook queue did not drain before shutdown", "err", err)
			}
		})
	}
	if usagePricing != nil {
		guard.Step("usage pricing", limits.Step, usagePricing.Wait)
	}
	guard.Step("lifecycle stack", limits.Step, lcStack.Stop)
	// Tear the tailnet proxy down before the listener it fronts. `tailscale
	// serve --bg` state lives in tailscaled and outlives this process, so
	// leaving it would keep publishing a local port that no longer has the
	// authenticated LAN listener behind it. Best-effort and never blocking:
	// boot restore re-applies it against the next bound port.
	guard.Step("tailscale serve off", bridgeStepLimit, bs.ShutdownServe)
	// Shared localhost pages go the same way: their serve entries live in
	// tailscaled and must not outlive the proxies behind them.
	guard.StepCtx("local shares close", localSharesCloseTimeout, localShares.CloseAll)
	// And the connector before that again, for the same reason: cloudflared is
	// a separate process that outlives this one, so leaving it would keep a
	// public hostname resolving to a port that is about to close. Stopping it
	// does not disable the bridge — boot restore starts a new one.
	guard.Step("tunnel stop", bridgeStepLimit, bs.ShutdownTunnel)
	guard.Step("keep-awake stop", bridgeStepLimit, bs.ShutdownKeepAwake)
	guard.StepCtx("mobile LAN listener", cfg.ShutdownTimeout, func(ctx context.Context) {
		if err := lan.Stop(ctx); err != nil {
			log.Error("mobile LAN listener shutdown", "err", err)
		}
	})
	guard.Step("cdc pipeline", limits.Step, func() {
		if err := cdcPipe.Stop(); err != nil {
			log.Error("cdc pipeline shutdown", "err", err)
		}
	})
	return runErr
}

func telemetryAppVersion(configured, buildVersion string) string {
	if configured != "" {
		return configured
	}
	buildVersion = strings.TrimSpace(buildVersion)
	if buildVersion == "dev" {
		return ""
	}
	return buildVersion
}

type reportSemanticSession interface {
	SendSemantic(context.Context, domain.SessionID, string, string) error
	InterruptTUI(context.Context, domain.SessionID) error
}

type reportSemanticDelivery struct {
	chat     *chatsvc.Service
	sessions reportSemanticSession
	store    interface {
		GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	}
}

func (d reportSemanticDelivery) Submit(ctx context.Context, id domain.SessionID, message, idempotencyKey string) error {
	if d.sessions == nil {
		return reportsvc.ErrReportDeliveryModeUnsupported
	}
	err := d.sessions.SendSemantic(ctx, id, message, idempotencyKey)
	if errors.Is(err, sessionmanager.ErrComposerBusy) {
		return fmt.Errorf("%w: %w", reportsvc.ErrOrchestratorBusy, err)
	}
	return err
}

func (d reportSemanticDelivery) Interrupt(ctx context.Context, id domain.SessionID) error {
	if d.store == nil {
		return reportsvc.ErrReportDeliveryModeUnsupported
	}
	rec, ok, err := d.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !ok {
		return sessionmanager.ErrNotFound
	}
	if domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		if d.sessions == nil {
			return reportsvc.ErrReportDeliveryModeUnsupported
		}
		return d.sessions.InterruptTUI(ctx, id)
	}
	if d.chat == nil {
		return reportsvc.ErrReportDeliveryModeUnsupported
	}
	if rec.HibernatedAt != nil {
		// A sleeping Chat session runs no turn, so there is nothing to cancel.
		// The message that follows wakes it; failing here would hold back a stuck
		// report for as long as the session sleeps.
		return nil
	}
	err = d.chat.Interrupt(ctx, id)
	// No controller also means no turn to cancel: a wake clears the sleep marker
	// before the new controller is attached, and a stuck report may land between.
	if errors.Is(err, chatsvc.ErrNoActiveTurn) || errors.Is(err, chatsvc.ErrNoController) {
		return nil
	}
	return err
}

func installedAgentHarness(target systeminstall.Target) (string, bool) {
	if target == systeminstall.TargetClaude {
		return "claude-code", true
	}
	if systeminstall.IsAgentTarget(target) {
		return string(target), true
	}
	return "", false
}

// harnessBinaryCache holds agent plugins that cache the executable they resolved.
type harnessBinaryCache interface {
	InvalidateBinaryResolution(harness domain.AgentHarness)
}

// resolverBinaryCache is the plugins an AgentResolver hands out.
type resolverBinaryCache struct{ agents ports.AgentResolver }

func (c resolverBinaryCache) InvalidateBinaryResolution(harness domain.AgentHarness) {
	if agent, ok := c.agents.Agent(harness); ok {
		if invalidator, ok := agent.(ports.AgentBinaryResolutionInvalidator); ok {
			invalidator.InvalidateBinaryResolution()
		}
	}
}

// pluginBinaryCache is one harness's plugin held outside any resolver.
type pluginBinaryCache struct {
	harness domain.AgentHarness
	plugin  ports.AgentBinaryResolutionInvalidator
}

func (c pluginBinaryCache) InvalidateBinaryResolution(harness domain.AgentHarness) {
	if harness == c.harness {
		c.plugin.InvalidateBinaryResolution()
	}
}

// invalidateHarnessBinary makes the harness's executable resolve again
// everywhere. Launches and install verification, the agent service, Chat
// drivers and model discovery each hold their own plugin instances, each
// caching the path it found: missing one leaves it on the binary from before
// the install.
func invalidateHarnessBinary(readiness ports.AgentReadinessProvider, harness string, caches ...harnessBinaryCache) {
	readiness.InvalidateAgentInstallation(harness)
	for _, cache := range caches {
		cache.InvalidateBinaryResolution(domain.AgentHarness(harness))
	}
}

func usagePipelineWatchRoots(roots usagesvc.SourceRoots) []string {
	return []string{
		roots.ClaudeProjects,
		roots.CodexSessions,
		roots.CodexArchived,
		roots.KimiHome,
		roots.PiSessions,
		roots.PiAgentSessions,
		roots.QwenUsage,
		roots.OMPSessions,
		roots.KimchiSessions,
		roots.PrimeAgentSessions,
		roots.GooseSessions,
		roots.OpenCodeData,
		roots.KiloData,
		roots.GrokSessions,
		roots.DeepSeekSessions,
		roots.AgyCLIConversations,
		roots.AgyACPConversations,
	}
}

// newLogger returns the daemon's slog logger. It writes to stderr so supervisors
// can capture it separately from any structured stdout protocol added later.
func newLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

// lockDataDir takes the data-dir lock. When another AO process holds it, as a
// predecessor still shutting down during a takeover does, it logs and waits up
// to wait for that process to exit, then refuses to start. On a file system
// that cannot lock it returns a nil lock (Release is a no-op) and no error.
func lockDataDir(ctx context.Context, dataDir string, wait time.Duration, log *slog.Logger) (*datadirlock.Lock, error) {
	lock, err := datadirlock.Acquire(ctx, dataDir, 0)
	if errors.Is(err, datadirlock.ErrUnsupported) {
		// Some NFS, SMB and FUSE mounts cannot lock files. Start unguarded, as AO
		// did before the lock, rather than refuse to run on them.
		log.Warn("data dir file system cannot lock files; starting without the single-daemon guard", "err", err)
		return nil, nil
	}
	if !errors.Is(err, datadirlock.ErrLocked) {
		return lock, err
	}
	log.Warn("waiting for another AO process to release the data dir", "err", err, "wait", wait)
	start := time.Now()
	lock, err = datadirlock.Acquire(ctx, dataDir, wait)
	if errors.Is(err, datadirlock.ErrLocked) {
		return nil, fmt.Errorf("%w; waited %s for it to exit, refusing to start", err, wait)
	}
	if err != nil {
		return nil, err
	}
	log.Info("data dir lock acquired", "waited", time.Since(start).Round(time.Millisecond))
	return lock, nil
}

func stabilizeWorkingDirectory(dataDir string) error {
	if dataDir == "" {
		return fmt.Errorf("daemon working directory: data dir is required")
	}
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return fmt.Errorf("daemon working directory: create %s: %w", dataDir, err)
	}
	if err := os.Chdir(dataDir); err != nil {
		return fmt.Errorf("daemon working directory: chdir %s: %w", dataDir, err)
	}
	return nil
}

// newAgentAccounts builds the Claude Code and Codex account catalog. Each
// account is a config folder under the state dir; "This computer" is the CLI's
// own folder, which AO never changes the login of.
func newAgentAccounts(cfg config.Config, store *sqlite.Store, codexHome string, codexAccounts ports.CodexAccountClientFactory, log *slog.Logger) *agentaccounts.Service {
	claudeHome, claudeConfig := strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR")), ""
	if claudeHome != "" {
		claudeConfig = filepath.Join(claudeHome, ".claude.json")
	} else if home, err := os.UserHomeDir(); err == nil {
		claudeHome, claudeConfig = filepath.Join(home, ".claude"), filepath.Join(home, ".claude.json")
	}
	claudePlugin := claudecodeagent.New()
	providers := []ports.AgentAccountProviderCLI{
		&agentaccount.Claude{
			Binary: claudePlugin.ResolveBinary, DeviceHome: claudeHome, DeviceConfig: claudeConfig,
			DeviceEnv: func() map[string]string { return claudePlugin.RuntimeCredentialEnv(cfg.DataDir) },
		},
		&agentaccount.Codex{Binary: codexagent.New().ResolveBinary, Accounts: codexAccounts, DeviceHome: codexHome},
	}
	return agentaccounts.New(store, providers, filepath.Join(cfg.StateDir, "agent-accounts"), nil, log)
}

// claudeModelGate marks Claude models the installed Claude Code is too old to
// use. Other agents' catalogs pass through unchanged.
func claudeModelGate(ctx context.Context, agentID string, catalog ports.AgentModelCatalog) ports.AgentModelCatalog {
	if agentID != string(domain.HarnessClaudeCode) {
		return catalog
	}
	binary := catalog.Metadata["binary"]
	if binary == "" {
		resolved, err := claudecodeagent.New().ResolveBinary(ctx)
		if err != nil {
			return catalog
		}
		binary = resolved
	}
	return claudecodeagent.GateModelCatalog(ctx, binary, catalog)
}
