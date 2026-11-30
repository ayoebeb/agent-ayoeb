package daemon

import (
	"context"
	"log/slog"
	"os"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
	liveserversvc "github.com/aoagents/agent-orchestrator/backend/internal/service/liveserver"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	shelltermsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
)

// previewOwner tags the command terminals that host managed preview servers.
const previewOwner = "preview-server"

// previewTerminals runs managed preview servers in shell-terminal PTYs, so the
// desktop can attach to the same terminal the server writes to.
type previewTerminals struct {
	terminals *shelltermsvc.Service
	runtime   interface {
		GetOutput(ctx context.Context, handle ports.RuntimeHandle, lines int) (string, error)
	}
}

func (p previewTerminals) Open(ctx context.Context, spec previewserver.TerminalSpec) (string, error) {
	terminal, err := p.terminals.OpenCommandTerminal(ctx, shelltermsvc.OpenCommandTerminalInput{
		Owner: previewOwner, Argv: spec.Argv, Env: spec.Env, WorkingDir: spec.Dir, Title: spec.Title,
	})
	if err != nil {
		return "", err
	}
	return terminal.HandleID, nil
}

func (p previewTerminals) Output(ctx context.Context, handleID string, lines int) (string, error) {
	return p.runtime.GetOutput(ctx, ports.RuntimeHandle{ID: handleID}, lines)
}

func (p previewTerminals) Alive(ctx context.Context, handleID string) (bool, error) {
	return p.terminals.IsShellTerminalChildAlive(ctx, handleID)
}

func (p previewTerminals) Close(ctx context.Context, handleID string) error {
	return p.terminals.CloseShellTerminal(ctx, handleID)
}

// previewTerminalReaper is the slice of the shell-terminal service needed to
// close preview terminals a previous daemon left running.
type previewTerminalReaper interface {
	CommandTerminalHandlesOwnedBy(ctx context.Context, owner string) ([]string, error)
	CloseShellTerminal(ctx context.Context, handleID string) error
}

// reapAbandonedPreviewTerminals closes the preview-server terminals of this app
// launch. Preview terminals are detached, so one survives a daemon crash that
// Electron recovers within the same launch, but the new preview manager starts
// with no runs and could neither show, stop nor deduplicate it while it kept
// holding its port. It runs before the daemon serves, so every such terminal is
// abandoned by construction. It returns how many were closed.
func reapAbandonedPreviewTerminals(ctx context.Context, svc previewTerminalReaper, log *slog.Logger) int {
	handles, err := svc.CommandTerminalHandlesOwnedBy(ctx, previewOwner)
	if err != nil {
		log.Warn("list abandoned preview terminals", "err", err)
		return 0
	}
	closed := 0
	for _, handle := range handles {
		if err := svc.CloseShellTerminal(ctx, handle); err != nil {
			log.Warn("close abandoned preview terminal", "handleId", handle, "err", err)
			continue
		}
		closed++
	}
	return closed
}

// liveServerDeps are the daemon pieces the live server service reads.
type liveServerDeps struct {
	dataDir  string
	managed  *previewserver.Manager
	sessions *sessionsvc.Service
	projects projectsvc.Manager
	runtime  ports.RuntimeProcessRootInspector
	// stagingCheck is the rule `ao staging start` applies to a checkout.
	stagingCheck func(ctx context.Context, project domain.ProjectID, id domain.SessionID) error
	// stagingRestart launches under the staging project lock.
	stagingRestart func(ctx context.Context, project domain.ProjectID, id domain.SessionID, configuration string) (previewserver.Status, error)
}

func newLiveServerService(d liveServerDeps) *liveserversvc.Service {
	return liveserversvc.New(liveserversvc.Deps{
		Managed:        d.managed,
		StagingCheck:   d.stagingCheck,
		StagingRestart: d.stagingRestart,
		Sessions: func(ctx context.Context, project domain.ProjectID) ([]liveserversvc.Session, error) {
			list, err := d.sessions.List(ctx, sessionsvc.ListFilter{ProjectID: project})
			if err != nil {
				return nil, err
			}
			out := make([]liveserversvc.Session, 0, len(list))
			for _, sess := range list {
				name := strings.TrimSpace(sess.DisplayName)
				if name == "" {
					name = string(sess.ID)
				}
				out = append(out, liveserversvc.Session{
					ID: sess.ID, Name: name, WorkspacePath: sess.Metadata.WorkspacePath,
					RootPIDs: d.rootPIDs(ctx, sess), Terminated: sess.IsTerminated,
					Orchestrator: sess.Kind == domain.KindOrchestrator,
				})
			}
			return out, nil
		},
		ProjectEnv: func(ctx context.Context, project domain.ProjectID) map[string]string {
			res, err := d.projects.Get(ctx, project)
			if err != nil || res.Project == nil || res.Project.Config == nil {
				return nil
			}
			return res.Project.Config.Env
		},
		Listeners: liveserversvc.SystemListeners,
		Table:     func(ctx context.Context) (*procmem.Table, error) { return procmem.Snapshot(ctx, nil) },
		Probe:     liveserversvc.SystemProbe,
		Kill:      liveserversvc.SystemKill,
		StartTime: previewserver.ProcessStartTime,
		SetPreview: func(ctx context.Context, id domain.SessionID, url string) error {
			_, err := d.sessions.SetPreview(ctx, id, url)
			return err
		},
		PreviewURL: func(ctx context.Context, id domain.SessionID) string {
			sess, err := d.sessions.Get(ctx, id)
			if err != nil {
				return ""
			}
			return sess.Metadata.PreviewURL
		},
		OwnPID: os.Getpid(),
	})
}

// rootPIDs names where a session's process tree starts: the runtime handle
// for terminal sessions, the provider host for Chat sessions. Failures yield
// no roots, so the session simply owns no detected servers.
func (d liveServerDeps) rootPIDs(ctx context.Context, sess domain.Session) []int {
	if sess.Mode == domain.SessionModeChat {
		if pid, ok := persistenthost.HostPID(d.dataDir, string(sess.ID)); ok {
			return []int{pid}
		}
		return nil
	}
	if sess.Metadata.RuntimeHandleID == "" {
		return nil
	}
	roots, err := d.runtime.ProcessRootPIDs(ctx, ports.RuntimeHandle{ID: sess.Metadata.RuntimeHandleID})
	if err != nil {
		return nil
	}
	return roots
}
