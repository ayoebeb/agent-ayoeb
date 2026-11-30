// Package staging keeps one project's staging checkout: the orchestrator's
// worktree on a local staging branch, where finished work comes together and
// runs so a person can test it. Merges are computed in the object database
// first and the worktree is only switched when all of them succeed, so a
// conflict leaves staging exactly as it was. Nothing here pushes.
package staging

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const mergeSubjectPrefix = "staging: merge "

// Result of one merge into staging.
const (
	ResultMerged   = "merged"
	ResultIncluded = "already included"
)

// Repo is one repository checkout inside a project.
type Repo struct {
	// Path is relative to the project root; "" is the root repository.
	Path string
	// ConfiguredBase is the project's configured default branch, "" for auto.
	ConfiguredBase string
}

// Project is what staging needs to know about one project.
type Project struct {
	Kind domain.ProjectKind
	// Orchestrator is the live orchestrator whose worktree is staging.
	Orchestrator domain.SessionID
	Workspace    string
	Repos        []Repo
	Env          map[string]string
}

// Worker is one worker session whose committed work can be merged.
type Worker struct {
	Workspace string
	Branch    string
}

// Managed is the slice of previewserver.Manager staging uses.
type Managed interface {
	Start(ctx context.Context, id domain.SessionID, workspace, configuration string, projectEnv map[string]string) (previewserver.Status, error)
	Stop(ctx context.Context, id domain.SessionID) (previewserver.Status, error)
	Status(id domain.SessionID) previewserver.Status
}

// Deps are the service's collaborators; every one is a seam for tests.
type Deps struct {
	Project func(ctx context.Context, id domain.ProjectID) (Project, error)
	Worker  func(ctx context.Context, project domain.ProjectID, id domain.SessionID) (Worker, error)
	// Bases resolves and refreshes a repository's default branch. It may
	// contact the remote, so only a sync uses it.
	Bases ports.WorkspaceDefaultBranchRefresher
	// LocalBase names the default branch's ref from local data only, so a
	// status read never waits on the remote or moves refs.
	LocalBase func(ctx context.Context, dir, configured string) (string, error)
	Managed   Managed
	// SetPreview points a session's Browser preview at url ("" clears it).
	SetPreview func(ctx context.Context, id domain.SessionID, url string) error
	// PreviewURL reads a session's current Browser preview URL.
	PreviewURL func(ctx context.Context, id domain.SessionID) string
	// Branch is the local staging branch name.
	Branch string
	// GitVersion reads `git version`; nil asks the installed Git.
	GitVersion func(ctx context.Context) (string, error)
}

// Service syncs and runs a project's staging checkout.
type Service struct {
	deps Deps

	mu    sync.Mutex
	locks map[domain.ProjectID]*sync.Mutex
}

// New builds the service.
func New(deps Deps) *Service {
	return &Service{deps: deps, locks: map[domain.ProjectID]*sync.Mutex{}}
}

// SyncRequest names what to merge on top of the default branch.
type SyncRequest struct {
	Workers []domain.SessionID
	PRs     []int
	// Fresh rebuilds staging from the default branch, dropping earlier merges.
	Fresh bool
}

// Merge is one source's outcome.
type Merge struct {
	Source string
	Commit string
	Result string
}

// RepoSync is what a sync did to one repository.
type RepoSync struct {
	Path   string
	Base   string
	Head   string
	Merged []Merge
}

// SyncResult reports a successful sync.
type SyncResult struct {
	Branch    string
	Workspace string
	Repos     []RepoSync
	Warnings  []string
}

// RepoStatus describes one repository of the staging checkout.
type RepoStatus struct {
	Path          string
	CurrentBranch string
	Head          string
	// Includes lists the work merged on top of the default branch.
	Includes []string
}

// Status is the state of a project's staging checkout and server.
type Status struct {
	Branch       string
	Orchestrator domain.SessionID
	Workspace    string
	Repos        []RepoStatus
	Server       previewserver.Status
}

type repoPlan struct {
	dir        string
	prevBranch string
	prevHead   string
	prevTip    string
	head       string
	result     RepoSync
}

type source struct {
	label  string
	commit string
}

func (s *Service) lock(id domain.ProjectID) func() {
	s.mu.Lock()
	l := s.locks[id]
	if l == nil {
		l = &sync.Mutex{}
		s.locks[id] = l
	}
	s.mu.Unlock()
	l.Lock()
	return l.Unlock
}

// Sync brings the staging branch up to the default branch and merges the
// chosen workers and pull requests into it.
func (s *Service) Sync(ctx context.Context, id domain.ProjectID, req SyncRequest) (SyncResult, error) {
	defer s.lock(id)()
	project, err := s.deps.Project(ctx, id)
	if err != nil {
		return SyncResult{}, err
	}
	if project.Kind == domain.ProjectKindScratch {
		return SyncResult{}, apierr.Invalid("STAGING_NO_GIT", "This project has no Git repository, so there are no branches to merge. Use `ao staging start` to run it from the orchestrator's folder.", nil)
	}
	if err := s.requireMergeTree(ctx, project.Workspace); err != nil {
		return SyncResult{}, err
	}
	if len(req.PRs) > 0 && len(project.Repos) > 1 {
		return SyncResult{}, apierr.Invalid("STAGING_PR_AMBIGUOUS", "A PR number does not say which repository of this workspace project it belongs to; merge the worker with --worker instead.", nil)
	}
	workers := make([]Worker, len(req.Workers))
	for i, workerID := range req.Workers {
		if workers[i], err = s.deps.Worker(ctx, id, workerID); err != nil {
			return SyncResult{}, err
		}
	}
	out := SyncResult{Branch: s.deps.Branch, Workspace: project.Workspace}
	var plans []repoPlan
	for _, repo := range project.Repos {
		dir := filepath.Join(project.Workspace, filepath.FromSlash(repo.Path))
		if repo.Path != "" && !isCheckout(dir) {
			out.Warnings = append(out.Warnings, repo.Path+": not a Git checkout in the orchestrator worktree; skipped")
			continue
		}
		plan, warnings, err := s.plan(ctx, dir, repo, req, workers)
		out.Warnings = append(out.Warnings, warnings...)
		if err != nil {
			return SyncResult{}, err
		}
		plans = append(plans, plan)
	}
	for i := range plans {
		if err := s.apply(ctx, &plans[i]); err != nil {
			return SyncResult{}, s.rollBack(context.WithoutCancel(ctx), plans[:i+1], err)
		}
		out.Repos = append(out.Repos, plans[i].result)
	}
	return out, nil
}

// requireMergeTree refuses a sync on a Git without `merge-tree --write-tree`
// (added in 2.38), which merges without touching the worktree. AO itself runs
// on older Git, so this requirement is staging's own.
func (s *Service) requireMergeTree(ctx context.Context, dir string) error {
	read := s.deps.GitVersion
	if read == nil {
		read = func(ctx context.Context) (string, error) { return git(ctx, dir, "version") }
	}
	out, err := read(ctx)
	if err != nil {
		return err
	}
	var major, minor int
	// An unrecognised version string is left to Git itself to refuse.
	parsed, _ := fmt.Sscanf(out, "git version %d.%d", &major, &minor)
	if parsed != 2 || major > 2 || (major == 2 && minor >= 38) {
		return nil
	}
	return apierr.Invalid("STAGING_GIT_TOO_OLD", fmt.Sprintf("ao staging sync needs Git 2.38 or newer; this computer has %d.%d. Update Git and sync again.", major, minor), nil)
}

// plan computes the new staging commit of one repository without touching its
// working tree or any branch.
func (s *Service) plan(ctx context.Context, dir string, repo Repo, req SyncRequest, workers []Worker) (repoPlan, []string, error) {
	var warnings []string
	prefix := ""
	if repo.Path != "" {
		prefix = repo.Path + ": "
	}
	changes, err := git(ctx, dir, "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=dirty")
	if err != nil {
		return repoPlan{}, nil, err
	}
	if changes != "" {
		return repoPlan{}, nil, apierr.Conflict("STAGING_DIRTY", prefix+"the orchestrator worktree has uncommitted changes to tracked files; commit or discard them there first:\n"+changes, nil)
	}
	target, err := s.deps.Bases.ResolveDefaultBranch(ctx, dir, repo.ConfiguredBase)
	if err != nil {
		return repoPlan{}, nil, apierr.Invalid("STAGING_NO_DEFAULT_BRANCH", prefix+"could not resolve the default branch; set it in the project settings: "+err.Error(), nil)
	}
	if target.Remote != "" && strings.HasPrefix(target.BaseRef, "refs/remotes/") {
		if err := s.deps.Bases.FetchDefaultBranch(ctx, dir, target); err != nil {
			warnings = append(warnings, prefix+"could not fetch "+target.Branch+"; used the last fetched copy")
		}
	}
	baseSHA, err := commitOf(ctx, dir, target.BaseRef)
	if err != nil {
		return repoPlan{}, warnings, apierr.Invalid("STAGING_NO_DEFAULT_BRANCH", prefix+"default branch "+target.Branch+" has no commit here: "+err.Error(), nil)
	}

	plan := repoPlan{dir: dir, result: RepoSync{Path: repo.Path, Base: target.Branch}}
	plan.prevBranch, _ = git(ctx, dir, "branch", "--show-current")
	plan.prevHead, _ = commitOf(ctx, dir, "HEAD")
	plan.prevTip, _ = commitOf(ctx, dir, "refs/heads/"+s.deps.Branch)

	baseSource := source{label: "default branch " + target.Branch, commit: baseSHA}
	if req.Fresh || plan.prevTip == "" {
		plan.head = baseSHA
		plan.result.Merged = append(plan.result.Merged, Merge{Source: baseSource.label, Commit: baseSHA, Result: ResultMerged})
	} else {
		plan.head = plan.prevTip
		if err := plan.merge(ctx, prefix, baseSource, true); err != nil {
			return repoPlan{}, warnings, err
		}
	}

	for i, worker := range workers {
		src, warning, err := workerSource(ctx, dir, repo.Path, req.Workers[i], worker, target.Remote)
		if warning != "" {
			warnings = append(warnings, prefix+warning)
		}
		if err != nil {
			return repoPlan{}, warnings, err
		}
		// A worker with nothing beyond the default branch in this repository
		// has nothing to merge here.
		if isAncestor(ctx, dir, src.commit, baseSHA) {
			plan.result.Merged = append(plan.result.Merged, Merge{Source: src.label, Commit: src.commit, Result: ResultIncluded})
			continue
		}
		if err := plan.merge(ctx, prefix, src, false); err != nil {
			return repoPlan{}, warnings, err
		}
	}
	for _, number := range req.PRs {
		src, err := prSource(ctx, dir, target.Remote, number)
		if err != nil {
			return repoPlan{}, warnings, err
		}
		if err := plan.merge(ctx, prefix, src, false); err != nil {
			return repoPlan{}, warnings, err
		}
	}
	plan.result.Head = plan.head
	return plan, warnings, nil
}

// merge adds src to the planned head. Work sources always get a merge commit,
// so Status can list what staging holds.
func (p *repoPlan) merge(ctx context.Context, prefix string, src source, fastForward bool) error {
	record := func(result string) {
		p.result.Merged = append(p.result.Merged, Merge{Source: src.label, Commit: src.commit, Result: result})
	}
	if isAncestor(ctx, p.dir, src.commit, p.head) {
		record(ResultIncluded)
		return nil
	}
	if fastForward && isAncestor(ctx, p.dir, p.head, src.commit) {
		p.head = src.commit
		record(ResultMerged)
		return nil
	}
	out, code, err := gitExit(ctx, p.dir, "merge-tree", "--write-tree", "--name-only", "--no-messages", p.head, src.commit)
	lines := strings.Split(out, "\n")
	if code == 1 {
		files := lines[1:]
		return apierr.Conflict("STAGING_MERGE_CONFLICT",
			fmt.Sprintf("%s%s conflicts with staging in: %s. Staging was left unchanged. Ask the worker that owns it to merge the default branch and resolve the conflict, or run `ao staging sync --fresh` with only the work you want to test.", prefix, src.label, strings.Join(files, ", ")),
			map[string]any{"source": src.label, "files": files})
	}
	if err != nil {
		return apierr.Conflict("STAGING_MERGE_FAILED", prefix+"could not merge "+src.label+"; staging was left unchanged: "+err.Error(), nil)
	}
	commit, err := git(ctx, p.dir, "-c", "user.name=AO Staging", "-c", "user.email=staging@ao.invalid",
		"commit-tree", lines[0], "-p", p.head, "-p", src.commit, "-m", mergeSubjectPrefix+src.label)
	if err != nil {
		return err
	}
	p.head = commit
	record(ResultMerged)
	return nil
}

func (s *Service) apply(ctx context.Context, p *repoPlan) error {
	if p.prevBranch == s.deps.Branch && p.prevHead == p.head {
		return nil
	}
	return s.switchTo(ctx, p.dir, "-C", s.deps.Branch, p.head)
}

// switchTo runs git switch without letting it replace ignored local files,
// which it otherwise overwrites silently.
func (s *Service) switchTo(ctx context.Context, dir string, args ...string) error {
	_, err := git(ctx, dir, append([]string{"switch", "--no-guess", "--no-overwrite-ignore"}, args...)...)
	return err
}

// rollBack restores every repository a failed sync reached, including the one
// that failed: git can report an error (a post-checkout hook) after it already
// moved HEAD and the working tree. What could not be restored is reported.
func (s *Service) rollBack(ctx context.Context, plans []repoPlan, cause error) error {
	var stuck []string
	for i := len(plans) - 1; i >= 0; i-- {
		if problem := s.restore(ctx, plans[i]); problem != "" {
			stuck = append(stuck, problem)
		}
	}
	const prefix = "Could not switch the orchestrator worktree to the new staging commit"
	if len(stuck) == 0 {
		return apierr.Conflict("STAGING_APPLY_FAILED", prefix+"; staging was left unchanged: "+cause.Error(), nil)
	}
	return apierr.Conflict("STAGING_RESTORE_FAILED",
		prefix+", and the previous state could not be fully restored. Check the orchestrator worktree: "+strings.Join(stuck, "; ")+". Cause: "+cause.Error(),
		map[string]any{"unrestored": stuck})
}

// restore puts one repository back and returns what still differs, "" when it
// is as it was. Git's own exit status is not trusted here: the same hook that
// failed the sync fails the switch back after it succeeded.
func (s *Service) restore(ctx context.Context, p repoPlan) string {
	if s.difference(ctx, p) == "" {
		return ""
	}
	switch {
	case p.prevBranch == s.deps.Branch:
		_ = s.switchTo(ctx, p.dir, "-C", s.deps.Branch, p.prevHead)
	case p.prevBranch != "":
		_ = s.switchTo(ctx, p.dir, p.prevBranch)
	case p.prevHead != "":
		_ = s.switchTo(ctx, p.dir, "--detach", p.prevHead)
	}
	if p.prevBranch != s.deps.Branch {
		if p.prevTip != "" {
			_, _ = git(ctx, p.dir, "branch", "-f", s.deps.Branch, p.prevTip)
		} else if _, err := commitOf(ctx, p.dir, "refs/heads/"+s.deps.Branch); err == nil {
			_, _ = git(ctx, p.dir, "branch", "-D", s.deps.Branch)
		}
	}
	return s.difference(ctx, p)
}

// difference describes how a repository differs from how the sync found it.
func (s *Service) difference(ctx context.Context, p repoPlan) string {
	name := p.result.Path
	if name == "" {
		name = "."
	}
	branch, _ := git(ctx, p.dir, "branch", "--show-current")
	head, _ := commitOf(ctx, p.dir, "HEAD")
	tip, _ := commitOf(ctx, p.dir, "refs/heads/"+s.deps.Branch)
	var problems []string
	if branch != p.prevBranch || head != p.prevHead {
		problems = append(problems, fmt.Sprintf("it is on %q at %.9s instead of %q at %.9s", branch, head, p.prevBranch, p.prevHead))
	}
	if tip != p.prevTip {
		problems = append(problems, fmt.Sprintf("%s is at %.9q instead of %.9q", s.deps.Branch, tip, p.prevTip))
	}
	// The worktree had no tracked changes when the sync began.
	if changes, err := git(ctx, p.dir, "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=dirty"); err != nil || changes != "" {
		problems = append(problems, "it has local changes to tracked files")
	}
	if len(problems) == 0 {
		return ""
	}
	return name + ": " + strings.Join(problems, ", ")
}

// workerSource is the commit a worker's checkout is on, or its recorded branch
// when the worktree is gone.
func workerSource(ctx context.Context, dir, repoPath string, id domain.SessionID, worker Worker, remote string) (source, string, error) {
	workerDir := filepath.Join(worker.Workspace, filepath.FromSlash(repoPath))
	if worker.Workspace != "" && isCheckout(workerDir) {
		commit, err := commitOf(ctx, workerDir, "HEAD")
		if err != nil {
			return source{}, "", err
		}
		branch, _ := git(ctx, workerDir, "branch", "--show-current")
		warning := ""
		if changes, err := git(ctx, workerDir, "status", "--porcelain"); err == nil && changes != "" {
			warning = fmt.Sprintf("worker %s has uncommitted changes; only its commits are merged", id)
		}
		return source{label: workerLabel(id, branch), commit: commit}, warning, nil
	}
	if worker.Branch != "" {
		refs := []string{"refs/heads/" + worker.Branch}
		if remote != "" {
			refs = append(refs, "refs/remotes/"+remote+"/"+worker.Branch)
		}
		for _, ref := range refs {
			if commit, err := commitOf(ctx, dir, ref); err == nil {
				return source{label: workerLabel(id, worker.Branch), commit: commit}, "", nil
			}
		}
	}
	return source{}, "", apierr.NotFound("STAGING_WORKER_BRANCH_NOT_FOUND", fmt.Sprintf("worker %s has no worktree or branch to merge", id))
}

func workerLabel(id domain.SessionID, branch string) string {
	if branch == "" {
		return "worker " + string(id)
	}
	return "worker " + string(id) + " (" + branch + ")"
}

// prSource fetches a pull request head (GitHub) or merge request head
// (GitLab) into a private ref.
func prSource(ctx context.Context, dir, remote string, number int) (source, error) {
	if remote == "" {
		return source{}, apierr.Invalid("STAGING_PR_NO_REMOTE", "This repository has no remote to fetch pull requests from.", nil)
	}
	n := strconv.Itoa(number)
	dest := "refs/ao/staging-pr/" + n
	var err error
	for _, ref := range []string{"refs/pull/" + n + "/head", "refs/merge-requests/" + n + "/head"} {
		if _, err = git(ctx, dir, "fetch", "--no-tags", "--quiet", remote, "+"+ref+":"+dest); err == nil {
			commit, err := commitOf(ctx, dir, dest)
			if err != nil {
				return source{}, err
			}
			return source{label: "PR #" + n, commit: commit}, nil
		}
	}
	return source{}, apierr.NotFound("STAGING_PR_NOT_FOUND", fmt.Sprintf("could not fetch PR #%s from %s: %v", n, remote, err))
}

// Status reports what staging holds and whether its server runs.
func (s *Service) Status(ctx context.Context, id domain.ProjectID) (Status, error) {
	project, err := s.deps.Project(ctx, id)
	if err != nil {
		return Status{}, err
	}
	out := Status{
		Branch: s.deps.Branch, Orchestrator: project.Orchestrator, Workspace: project.Workspace,
		Server: s.deps.Managed.Status(project.Orchestrator),
	}
	if project.Kind == domain.ProjectKindScratch {
		return out, nil
	}
	for _, repo := range project.Repos {
		dir := filepath.Join(project.Workspace, filepath.FromSlash(repo.Path))
		if !isCheckout(dir) {
			continue
		}
		state := RepoStatus{Path: repo.Path}
		state.CurrentBranch, _ = git(ctx, dir, "branch", "--show-current")
		state.Head, _ = commitOf(ctx, dir, "refs/heads/"+s.deps.Branch)
		state.Includes = s.includes(ctx, dir, repo.ConfiguredBase, state.Head)
		out.Repos = append(out.Repos, state)
	}
	return out, nil
}

// includes lists the work merged into staging on top of the default branch.
func (s *Service) includes(ctx context.Context, dir, configuredBase, head string) []string {
	if head == "" {
		return nil
	}
	revisions := head
	// Without a locally known default branch the whole first-parent line is
	// read; only AO's own merge subjects are listed either way.
	if base, err := s.deps.LocalBase(ctx, dir, configuredBase); err == nil && base != "" {
		revisions = base + ".." + head
	}
	log, err := git(ctx, dir, "log", "--first-parent", "--merges", "--format=%s", revisions)
	if err != nil {
		return nil
	}
	var out []string
	for _, subject := range strings.Split(log, "\n") {
		if label, ok := strings.CutPrefix(subject, mergeSubjectPrefix); ok && !strings.HasPrefix(label, "default branch ") {
			out = append(out, label)
		}
	}
	return out
}

// Start runs a .ao/launch.json configuration from the staging checkout. It is
// the orchestrator session's managed server, so it shows in Live with a
// terminal, and an app target opens in that session's Browser.
func (s *Service) Start(ctx context.Context, id domain.ProjectID, configuration string) (previewserver.Status, error) {
	defer s.lock(id)()
	project, err := s.deps.Project(ctx, id)
	if err != nil {
		return previewserver.Status{}, err
	}
	return s.start(ctx, project, configuration)
}

// Restart is Start for the server session already runs (Live's Restart). It
// holds the project lock from the checkout check to the launch, so a sync
// cannot change the files in between.
func (s *Service) Restart(ctx context.Context, id domain.ProjectID, session domain.SessionID, configuration string) (previewserver.Status, error) {
	defer s.lock(id)()
	project, err := s.deps.Project(ctx, id)
	if err != nil {
		return previewserver.Status{}, err
	}
	if err := current(project, session); err != nil {
		return previewserver.Status{}, err
	}
	return s.start(ctx, project, configuration)
}

// start launches a configuration from a checked staging checkout. The caller
// holds the project lock.
func (s *Service) start(ctx context.Context, project Project, configuration string) (previewserver.Status, error) {
	if err := s.requireStaging(ctx, project); err != nil {
		return previewserver.Status{}, err
	}
	orchestrator := project.Orchestrator
	previous := s.deps.Managed.Status(orchestrator)
	status, err := s.deps.Managed.Start(ctx, orchestrator, project.Workspace, configuration, project.Env)
	if err != nil {
		current := s.deps.Managed.Status(orchestrator)
		if current.State != previewserver.StateReady || current.URL != previous.URL {
			s.clearPreview(context.WithoutCancel(ctx), orchestrator, previous.URL)
		}
		return previewserver.Status{}, err
	}
	if status.TargetKind == previewserver.TargetApp && s.deps.SetPreview != nil {
		if err := s.deps.SetPreview(ctx, orchestrator, status.URL); err != nil {
			_, stopErr := s.deps.Managed.Stop(context.WithoutCancel(ctx), orchestrator)
			return previewserver.Status{}, errors.Join(err, stopErr)
		}
	}
	return status, nil
}

// Eligible reports whether session's server runs from the project's staging
// checkout as Start requires it, so nothing is presented or restarted as
// Staging that Start would refuse.
func (s *Service) Eligible(ctx context.Context, id domain.ProjectID, session domain.SessionID) error {
	project, err := s.deps.Project(ctx, id)
	if err != nil {
		return err
	}
	if err := current(project, session); err != nil {
		return err
	}
	return s.requireStaging(ctx, project)
}

// current requires session to be the one whose worktree is staging.
func current(project Project, session domain.SessionID) error {
	if project.Orchestrator != session {
		return apierr.Conflict("STAGING_NOT_SYNCED", "This server does not run from the project's current staging checkout.", nil)
	}
	return nil
}

func (s *Service) requireStaging(ctx context.Context, project Project) error {
	off := s.offStaging(ctx, project)
	if len(off) == 0 {
		return nil
	}
	return apierr.Conflict("STAGING_NOT_SYNCED",
		"Not on "+s.deps.Branch+" yet in the orchestrator worktree: "+strings.Join(off, ", ")+"; the orchestrator has to run `ao staging sync` first.",
		map[string]any{"repos": off})
}

// offStaging names the checkouts of the staging worktree that are not on the
// staging branch. Every one counts: a workspace project's child checkout can be
// recreated on a fresh branch while its root stays on staging.
func (s *Service) offStaging(ctx context.Context, project Project) []string {
	if project.Kind == domain.ProjectKindScratch {
		return nil
	}
	var off []string
	for _, repo := range project.Repos {
		dir := filepath.Join(project.Workspace, filepath.FromSlash(repo.Path))
		if repo.Path != "" && !isCheckout(dir) {
			continue
		}
		if branch, _ := git(ctx, dir, "branch", "--show-current"); branch != s.deps.Branch {
			name := repo.Path
			if name == "" {
				name = "the root repository"
			}
			off = append(off, name)
		}
	}
	return off
}

// Stop ends the staging server.
func (s *Service) Stop(ctx context.Context, id domain.ProjectID) (previewserver.Status, error) {
	defer s.lock(id)()
	project, err := s.deps.Project(ctx, id)
	if err != nil {
		return previewserver.Status{}, err
	}
	previous := s.deps.Managed.Status(project.Orchestrator)
	status, err := s.deps.Managed.Stop(ctx, project.Orchestrator)
	if err != nil {
		return previewserver.Status{}, err
	}
	s.clearPreview(ctx, project.Orchestrator, previous.URL)
	return status, nil
}

func (s *Service) clearPreview(ctx context.Context, id domain.SessionID, url string) {
	if url == "" || s.deps.SetPreview == nil || s.deps.PreviewURL == nil || s.deps.PreviewURL(ctx, id) != url {
		return
	}
	_ = s.deps.SetPreview(ctx, id, "")
}

func isCheckout(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, ".git"))
	return err == nil
}

func commitOf(ctx context.Context, dir, ref string) (string, error) {
	return git(ctx, dir, "rev-parse", "--verify", "--quiet", "--end-of-options", ref+"^{commit}")
}

func isAncestor(ctx context.Context, dir, ancestor, of string) bool {
	_, err := git(ctx, dir, "merge-base", "--is-ancestor", ancestor, of)
	return err == nil
}

func git(ctx context.Context, dir string, args ...string) (string, error) {
	out, _, err := gitExit(ctx, dir, args...)
	return out, err
}

// gitExit runs git in dir and also reports its exit code (-1 when it did not
// run), because merge-tree signals a conflict with exit status 1.
func gitExit(ctx context.Context, dir string, args ...string) (string, int, error) {
	cmd := aoprocess.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	out := strings.TrimSpace(strings.ReplaceAll(stdout.String(), "\r\n", "\n"))
	if err == nil {
		return out, 0, nil
	}
	code := -1
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		code = exitErr.ExitCode()
	}
	return out, code, fmt.Errorf("git %s: %w: %s", args[0], err, strings.TrimSpace(stderr.String()))
}
