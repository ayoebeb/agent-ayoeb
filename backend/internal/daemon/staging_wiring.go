package daemon

import (
	"context"
	"fmt"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/gitdefault"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	stagingsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/staging"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

type stagingSessions interface {
	List(ctx context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error)
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
	SetPreview(ctx context.Context, id domain.SessionID, previewURL string) (domain.Session, error)
}

// newStagingService wires the project staging checkout: the live
// orchestrator's worktree, run through the managed preview servers.
func newStagingService(dataDir string, managed *previewserver.Manager, sessions stagingSessions, projects previewRootProjects, repos projectRepoResolver) (*stagingsvc.Service, error) {
	// Only default-branch resolution and fetching are used.
	git, err := gitworktree.New(gitworktree.Options{
		ManagedRoot:  filepath.Join(dataDir, "worktrees"),
		RepoResolver: repos,
	})
	if err != nil {
		return nil, fmt.Errorf("staging workspace: %w", err)
	}
	return stagingsvc.New(stagingsvc.Deps{
		Project: stagingProjectLookup(sessions, projects),
		Worker: func(ctx context.Context, project domain.ProjectID, id domain.SessionID) (stagingsvc.Worker, error) {
			sess, err := sessions.Get(ctx, id)
			if err != nil {
				return stagingsvc.Worker{}, err
			}
			if sess.ProjectID != project || sess.Kind == domain.KindOrchestrator {
				return stagingsvc.Worker{}, apierr.Invalid("STAGING_NOT_A_WORKER", fmt.Sprintf("%s is not a worker of project %s", id, project), nil)
			}
			return stagingsvc.Worker{Workspace: sess.Metadata.WorkspacePath, Branch: sess.Metadata.Branch}, nil
		},
		Bases: git,
		LocalBase: func(ctx context.Context, dir, configured string) (string, error) {
			// A configured branch resolves from local refs alone; auto would
			// ask the remote, so it reads the cached default instead.
			if configured != "" {
				target, err := git.ResolveDefaultBranch(ctx, dir, configured)
				return target.BaseRef, err
			}
			resolution, err := gitdefault.New("", nil).Inspect(ctx, dir)
			return resolution.Ref, err
		},
		Managed: managed,
		SetPreview: func(ctx context.Context, id domain.SessionID, url string) error {
			_, err := sessions.SetPreview(ctx, id, url)
			return err
		},
		PreviewURL: func(ctx context.Context, id domain.SessionID) string {
			sess, err := sessions.Get(ctx, id)
			if err != nil {
				return ""
			}
			return sess.Metadata.PreviewURL
		},
		Branch: sessionmanager.StagingBranch(dataDir),
	}), nil
}

func stagingProjectLookup(sessions stagingSessions, projects previewRootProjects) func(context.Context, domain.ProjectID) (stagingsvc.Project, error) {
	return func(ctx context.Context, id domain.ProjectID) (stagingsvc.Project, error) {
		res, err := projects.Get(ctx, id)
		if err != nil {
			return stagingsvc.Project{}, err
		}
		if res.Project == nil {
			return stagingsvc.Project{}, apierr.Invalid("PROJECT_DEGRADED", "The project cannot be read; check `ao project get`.", nil)
		}
		list, err := sessions.List(ctx, sessionsvc.ListFilter{ProjectID: id})
		if err != nil {
			return stagingsvc.Project{}, err
		}
		var orchestrator *domain.Session
		for i := range list {
			sess := &list[i]
			if sess.Kind != domain.KindOrchestrator || sess.IsTerminated || sess.Metadata.WorkspacePath == "" {
				continue
			}
			if orchestrator == nil || sess.CreatedAt.After(orchestrator.CreatedAt) {
				orchestrator = sess
			}
		}
		if orchestrator == nil {
			return stagingsvc.Project{}, apierr.Conflict("STAGING_NO_ORCHESTRATOR", "Staging is the orchestrator's worktree; start this project's orchestrator first.", nil)
		}
		out := stagingsvc.Project{
			Kind: res.Project.Kind, Orchestrator: orchestrator.ID, Workspace: orchestrator.Metadata.WorkspacePath,
			Repos: []stagingsvc.Repo{{}},
		}
		if cfg := res.Project.Config; cfg != nil {
			out.Repos[0].ConfiguredBase = cfg.WorktreeBaseBranch()
			out.Env = cfg.Env
		}
		for _, repo := range res.Project.WorkspaceRepos {
			out.Repos = append(out.Repos, stagingsvc.Repo{Path: repo.RelativePath})
		}
		return out, nil
	}
}
