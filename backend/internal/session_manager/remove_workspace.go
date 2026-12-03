package sessionmanager

import (
	"context"
	"errors"
	"fmt"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// cleanWorkspaceRemover is the workspace adapter's strict teardown: it removes a
// clean worktree whole or leaves it as it was.
type cleanWorkspaceRemover interface {
	RemoveClean(ctx context.Context, info ports.WorkspaceInfo) error
}

// RemoveEndedWorkspace removes one ended session's worktree for a disk cleanup
// the user asked for, through the same steps as `ao session cleanup`: the
// session's operation guard, the ownership check, the shell terminal gate,
// attachment import, the project's pre-remove commands and the workspace
// adapter. Branches stay.
//
// It is stricter than cleanup. verify is asked before anything is touched and
// again right before the directory goes. noTerminal is asked right before the
// terminal gate, which closes terminals: an open one must keep the workspace
// instead. Any error keeps the workspace, except ports.ErrWorkspaceDeferred: the
// worktree is gone from git and the rest of its files go at the next start.
//
// A refusal is returned to the caller and not recorded as the session's cleanup
// outcome: the user asked about disk space, and nothing about the session changed.
func (m *Manager) RemoveEndedWorkspace(ctx context.Context, id domain.SessionID, verify, noTerminal func(context.Context) error) error {
	remover, ok := m.workspace.(cleanWorkspaceRemover)
	if !ok {
		return errors.New("this workspace cannot be removed safely")
	}
	if err := m.beginAgentOperation(ctx, id, agentOperationKill); err != nil {
		if errors.Is(err, errAgentOperationInProgress) {
			return errors.New("another operation on the session is running")
		}
		return err
	}
	defer m.endAgentOperation(id, agentOperationKill)

	ended := func() (domain.SessionRecord, ports.WorkspaceInfo, error) {
		rec, found, err := m.store.GetSession(ctx, id)
		switch {
		case err != nil:
			return rec, ports.WorkspaceInfo{}, fmt.Errorf("read session: %w", err)
		case !found || !rec.IsTerminated:
			return rec, ports.WorkspaceInfo{}, errors.New("its session has not ended")
		}
		ws := workspaceInfo(rec)
		if ws.Path == "" {
			return rec, ws, errors.New("its session records no workspace")
		}
		inUse, err := m.isWorkspaceInUse(ctx, rec.ProjectID, ws.Path, "")
		switch {
		case err != nil:
			return rec, ws, fmt.Errorf("check workspace ownership: %w", err)
		case inUse:
			return rec, ws, errors.New("a session that has not ended uses it")
		}
		return rec, ws, nil
	}
	rec, ws, err := ended()
	if err != nil {
		return err
	}
	if _, project, err := m.workspaceProjectRows(ctx, rec); err != nil {
		return fmt.Errorf("read workspace repositories: %w", err)
	} else if project {
		return errors.New("a workspace project's session; use `ao session cleanup`")
	}
	if err := verify(ctx); err != nil {
		return err
	}
	if err := noTerminal(ctx); err != nil {
		return err
	}
	release, err := m.beginShellTerminalTeardown(ctx, id)
	if err != nil {
		return fmt.Errorf("a shell terminal is still open: %w", err)
	}
	if release != nil {
		defer release()
	}
	if err := m.importAttachments(ctx, rec); err != nil {
		return fmt.Errorf("its attachments could not be preserved: %w", err)
	}
	if err := m.runPreRemove(rec.ProjectID, ws.Path); err != nil {
		return fmt.Errorf("the project's pre-remove command failed: %w", err)
	}
	releaseGate := m.acquireWorkspaceGate(rec.ProjectID)
	defer releaseGate()
	if _, _, err := ended(); err != nil {
		return err
	}
	if err := verify(ctx); err != nil {
		return err
	}
	// Like kill: once the removal starts, a cancelled request must not leave the
	// worktree gone and its records behind.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), killTeardownBudget)
	defer cancel()
	err = remover.RemoveClean(ctx, ws)
	if err != nil && !errors.Is(err, ports.ErrWorkspaceDeferred) {
		return err
	}
	m.cleanupAgentWorkspace(ctx, rec, ws.Path)
	m.cleanupSystemPromptDir(rec.ID)
	m.recordSettledWorkspaceCleanup(ctx, rec, domain.DispositionRemoved)
	return err
}
