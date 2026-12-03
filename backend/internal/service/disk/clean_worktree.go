package disk

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A whole worktree goes only when the report's every rule passes (verdict yes),
// its session is terminated, every pull request of every session that used the
// directory is merged, and it is one plain git worktree under AO's own root.
// removalBlock says what stands in the way.

func (s *Service) removalBlock(ctx context.Context, known facts, c *candidate, row Worktree) string {
	switch {
	case row.Verdict != VerdictYes:
		return ruleText(row.Rule)
	case !row.Known || row.SessionState != "terminated":
		return "its session has not ended"
	case row.PRStatus != PRMerged:
		return "not every pull request of its session is merged"
	case row.Outside:
		return "it is outside AO's worktree folder"
	case len(c.nested) > 0:
		return "other git worktrees are inside it"
	}
	key := pathKey(c.path)
	session := known.byPath[key]
	if session == nil || pathKey(session.record.Metadata.WorkspacePath) != key {
		return "its session records another workspace folder"
	}
	for _, claimed := range known.claims {
		if pathKey(claimed.path) != key {
			continue
		}
		pulls, err := s.deps.Store.ListPRsBySession(ctx, claimed.session.record.ID)
		if err != nil {
			return "the pull requests of " + string(claimed.session.record.ID) + " could not be read"
		}
		for _, pull := range pulls {
			if !pull.Merged {
				return fmt.Sprintf("pull request #%d of %s is not merged", pull.Number, claimed.session.record.ID)
			}
		}
	}
	return ""
}

// ruleText is the report's blocking rule in words.
func ruleText(rule Rule) string {
	switch rule {
	case RuleMissing:
		return "the folder is gone"
	case RuleOrchestrator:
		return "a live orchestrator's folder"
	case RuleLiveAgent:
		return "an agent is running"
	case RuleReviewer:
		return "a reviewer is running"
	case RuleTerminal:
		return "a terminal is open"
	case RuleProcess:
		return "a process is using it"
	case RuleSessionOpen:
		return "its session has not ended"
	case RuleOwnerOpen:
		return "the session that likely made it has not ended"
	case RuleGitLocked:
		return "git has it locked"
	case RuleNotAWorktree:
		return "it is not a git worktree"
	case RuleGitUnknown:
		return "its git state is unknown"
	case RuleChanged:
		return "it has uncommitted changes"
	case RuleUntracked:
		return "it has untracked files"
	case RuleDetached:
		return "its HEAD is detached"
	case RuleRemoteUnknown:
		return "whether its commits are pushed is unknown"
	case RuleUnpushed:
		return "it has unpushed commits"
	case RuleLocalFiles:
		return "it has ignored .env, local settings or database files"
	case RulePackageFiles:
		return "packages in node_modules ship ignored settings files"
	case RulePRNotMerged:
		return "a pull request of its session is not merged"
	case RuleNoPR:
		return "its session has no pull request"
	case RulePRUnknown:
		return "its pull requests are unknown"
	case RuleNotInMergedPR:
		return "its commits are not all in a merged pull request"
	case RuleUnreadable:
		return "something in it is locked or unreadable"
	case RuleFactsUnknown:
		return "processes, reviewers or terminals could not be checked"
	}
	return "it could not be checked"
}

func (s *Service) planWorktrees(plan *CleanPlan, report Report) {
	for _, row := range report.Worktrees {
		if !row.removable {
			plan.Kept = append(plan.Kept, CleanKept{Kind: CleanWorktree, Path: row.Path, Bytes: row.Bytes, SessionID: row.SessionID, Reason: row.keep})
			continue
		}
		numbers := make([]string, 0, len(row.PullRequests))
		for _, pull := range row.PullRequests {
			numbers = append(numbers, fmt.Sprintf("#%d", pull.Number))
		}
		plan.Items = append(plan.Items, CleanItem{
			Kind: CleanWorktree, Path: row.Path, Bytes: row.Bytes, Count: 1, SessionID: row.SessionID,
			Reason: fmt.Sprintf("session %s ended, pull requests %s merged, nothing uncommitted, unpushed or local in it; its branch %s stays",
				row.SessionID, strings.Join(numbers, " "), row.Git.Branch),
		})
	}
}

// recheck measures one directory again, from fresh records and processes.
func (s *Service) recheck(ctx context.Context, path string) (Worktree, error) {
	var warnings []string
	warn := func(format string, args ...any) { warnings = append(warnings, fmt.Sprintf(format, args...)) }
	known, err := s.readFacts(ctx, warn)
	if err != nil {
		return Worktree{}, err
	}
	known.processes, err = s.deps.listProcesses(ctx)
	if err != nil {
		known.processesUnknown = true
	}
	candidates, err := s.findWorktrees(ctx, s.worktreeRoot(), known, warn)
	if err != nil {
		return Worktree{}, err
	}
	for _, c := range candidates {
		if pathKey(c.path) == pathKey(path) {
			return s.measureWorktree(ctx, newWalker(), newGitReader(s.deps.onGit), known, c)
		}
	}
	return Worktree{}, errors.New("it is no longer a worktree AO can check")
}

func (s *Service) applyWorktree(ctx context.Context, log *cleanLog, item CleanItem, outcome *CleanOutcome) error {
	if s.deps.RemoveWorkspace == nil {
		outcome.Skipped = "worktrees cannot be removed here"
		return nil
	}
	var last Worktree
	verify := func(ctx context.Context) error {
		row, err := s.recheck(ctx, item.Path)
		switch {
		case err != nil:
			return err
		case !row.removable:
			return errors.New(row.keep)
		case row.SessionID != item.SessionID:
			return fmt.Errorf("it now belongs to session %s", row.SessionID)
		}
		last = row
		return nil
	}
	id := domain.SessionID(item.SessionID)
	noTerminal := func(ctx context.Context) error {
		terminals, err := s.deps.Store.SelectShellTerminalsBySessionID(ctx, id)
		switch {
		case err != nil:
			return fmt.Errorf("its terminals could not be checked: %w", err)
		case len(terminals) > 0:
			return errors.New("a terminal is open")
		}
		return nil
	}
	err := s.deps.RemoveWorkspace(ctx, id, verify, noTerminal)
	switch {
	case errors.Is(err, ports.ErrWorkspaceDeferred):
		outcome.Skipped = "some of its files could not be unlinked yet; AO removes them at its next start"
	case err != nil:
		if ctx.Err() != nil {
			return ctx.Err()
		}
		outcome.Skipped = err.Error()
		return nil
	}
	outcome.Removed, outcome.Bytes, outcome.Count = true, last.Bytes, 1
	return log.removed(CleanWorktree, item.Path, last.Bytes, item.SessionID,
		"session ended and every pull request merged; branch "+last.Git.Branch+" kept")
}
