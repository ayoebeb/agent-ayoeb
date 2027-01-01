package stand

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

// listAuto derives the automatic items from the facts AO already holds. Nothing
// here is stored: an item is gone as soon as its fact is.
func (s *Service) listAuto(ctx context.Context, project domain.ProjectID, names map[domain.ProjectID]string) ([]AutoItem, error) {
	sessions := s.bound()
	out := []AutoItem{}
	// A project that was removed has no name here and shows nothing; a session
	// outside any project has an empty id and is kept.
	add := func(item domain.StandAutoItem) {
		name, known := names[item.ProjectID]
		if (item.ProjectID != "" && !known) || (project != "" && item.ProjectID != project) {
			return
		}
		out = append(out, AutoItem{StandAutoItem: item, ProjectName: name})
	}
	if sessions != nil {
		if err := s.autoSessions(ctx, sessions, project, add); err != nil {
			return nil, err
		}
	}
	if err := s.autoUsagePrompts(ctx, project, add); err != nil {
		return nil, err
	}
	if err := s.autoParked(ctx, add); err != nil {
		return nil, err
	}
	if err := s.autoAutonomous(ctx, add); err != nil {
		return nil, err
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Since.Before(out[j].Since) })
	return out, nil
}

// autoAutonomous adds one item per open Autonomous run, so the owner sees it
// without opening the chat. A run that needs the owner sits in "you"; a run that
// works or waits for a usage limit to end sits in "others". The parked items of a
// run keep their own rows.
func (s *Service) autoAutonomous(ctx context.Context, add func(domain.StandAutoItem)) error {
	runs, err := s.store.ListOpenAutopilotRuns(ctx)
	if err != nil {
		return fmt.Errorf("stand: autonomous runs: %w", err)
	}
	for _, run := range runs {
		group := domain.StandGroupOthers
		detail := fmt.Sprintf("%d/%d", run.Iteration+1, run.MaxIterations)
		switch run.State {
		case domain.AutopilotParked:
			group, detail = domain.StandGroupYou, "parked"
		case domain.AutopilotPausedUsageLimit:
			detail = "paused"
		}
		add(domain.StandAutoItem{
			Kind: domain.StandAutoAutonomous, Group: group, ProjectID: run.ProjectID, SessionID: run.SessionID,
			Key: run.ID, Title: singleLine(run.Task), Detail: detail, Since: run.StartedAt,
		})
	}
	return nil
}

// autoSessions adds one item per live worker, carrying its pull request and
// reviewer, and one for an orchestrator that waits on an approval or input.
func (s *Service) autoSessions(ctx context.Context, sessions Sessions, project domain.ProjectID, add func(domain.StandAutoItem)) error {
	active := true
	views, err := sessions.List(ctx, sessionsvc.ListFilter{ProjectID: project, Active: &active})
	if err != nil {
		return fmt.Errorf("stand: list sessions: %w", err)
	}
	reviews, err := s.reviewStates(ctx)
	if err != nil {
		return err
	}
	for _, view := range views {
		if view.IsTerminated {
			continue
		}
		fact := domain.StandAutoItem{
			Group: domain.StandGroupOthers, ProjectID: view.ProjectID, SessionID: view.ID, Key: string(view.ID),
			Title: sessionTitle(view), Who: string(view.Harness), Status: view.Status,
			Since: view.Activity.LastActivityAt,
		}
		if view.Status == domain.StatusNeedsInput {
			fact.Group = domain.StandGroupYou
		}
		if view.Kind == domain.KindOrchestrator {
			if view.Status == domain.StatusNeedsInput {
				fact.Kind = domain.StandAutoOrchestratorInput
				add(fact)
			}
			continue
		}
		fact.Kind = domain.StandAutoWorker
		fact.PR = openPR(view.PRs)
		// A merged worker is finished work, not something that runs or waits.
		if view.Status == domain.StatusMerged {
			continue
		}
		fact.Review = reviews[view.ID]
		if view.UsageLimit != nil {
			fact.ResumesAt = view.UsageLimit.ResetsAt
		}
		add(fact)
	}
	return nil
}

// reviewStates is the reviewer state of each worker. A paused pass wins over a
// running one: it is the one that needs explaining.
func (s *Service) reviewStates(ctx context.Context) (map[domain.SessionID]domain.StandReviewState, error) {
	running, err := s.store.ListRunningReviewRuns(ctx)
	if err != nil {
		return nil, fmt.Errorf("stand: running reviews: %w", err)
	}
	paused, err := s.store.ListPausedReviewRuns(ctx)
	if err != nil {
		return nil, fmt.Errorf("stand: paused reviews: %w", err)
	}
	out := map[domain.SessionID]domain.StandReviewState{}
	for _, run := range running {
		out[run.SessionID] = domain.StandReviewRunning
	}
	for _, run := range paused {
		out[run.SessionID] = domain.StandReviewPaused
	}
	return out, nil
}

// autoUsagePrompts adds the open switch-or-wait questions: each one waits on
// the owner. A question belongs to an account, so it shows for every project
// with a session stopped on it, once in the all-projects view. It asks the
// usage-limit service which questions can still be answered, so the Stand never
// shows one the answer screen does not know.
func (s *Service) autoUsagePrompts(ctx context.Context, project domain.ProjectID, add func(domain.StandAutoItem)) error {
	s.mu.RLock()
	source := s.usagePrompts
	s.mu.RUnlock()
	if source == nil {
		return nil
	}
	prompts, err := source.ListPrompts(ctx)
	if err != nil {
		return fmt.Errorf("stand: usage-limit prompts: %w", err)
	}
	for _, prompt := range prompts {
		for _, session := range prompt.Sessions {
			if project != "" && session.ProjectID != project {
				continue
			}
			add(domain.StandAutoItem{
				Kind: domain.StandAutoUsagePrompt, Group: domain.StandGroupYou, ProjectID: session.ProjectID,
				Key: prompt.ID, Title: limitTitle(prompt.Provider, prompt.WindowLabel),
				ResumesAt: prompt.ResetsAt, Since: prompt.CreatedAt,
			})
			break
		}
	}
	return nil
}

func (s *Service) autoParked(ctx context.Context, add func(domain.StandAutoItem)) error {
	events, projects, err := s.store.ListAllOpenParkedAutopilotEvents(ctx)
	if err != nil {
		return fmt.Errorf("stand: parked items: %w", err)
	}
	for i, event := range events {
		add(domain.StandAutoItem{
			Kind: domain.StandAutoParked, Group: domain.StandGroupYou, ProjectID: projects[i], SessionID: event.SessionID,
			Key: event.ID, Title: singleLine(event.Summary), Detail: block(event.Detail), Since: event.CreatedAt,
		})
	}
	return nil
}

// limitTitle names a limit as "Claude 5-hour".
func limitTitle(provider, windowLabel string) string {
	if provider != "" {
		provider = strings.ToUpper(provider[:1]) + provider[1:]
	}
	return strings.TrimSpace(provider + " " + windowLabel)
}

func sessionTitle(view domain.Session) string {
	if name := strings.TrimSpace(view.DisplayName); name != "" {
		return name
	}
	return string(view.ID)
}

// openPR is the session's first open pull request, by number.
func openPR(prs []domain.PRFacts) *domain.StandPR {
	var best *domain.PRFacts
	for i := range prs {
		pr := &prs[i]
		if pr.Merged || pr.Closed {
			continue
		}
		if best == nil || pr.Number < best.Number {
			best = pr
		}
	}
	if best == nil {
		return nil
	}
	return &domain.StandPR{Number: best.Number, URL: best.URL, Draft: best.Draft, CI: best.CI, Review: best.Review}
}
