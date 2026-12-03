package disk

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// discardedDir is where gitworktree parks a removed worktree before it is gone.
const discardedDir = ".discarded"

// candidate is a directory that becomes a row of the report.
type candidate struct {
	path      string
	projectID string
	outside   bool
	record    *gitworktree.WorktreeEntry
	// repo is the project repository that lists record.
	repo string
	// nested are git worktrees inside path, measured as part of it.
	nested []listedWorktree
}

// listedWorktree is a git worktree and the project repository that lists it.
type listedWorktree struct {
	gitworktree.WorktreeEntry
	repo string
}

// claim is a directory a session has recorded as its own.
type claim struct {
	path    string
	session *sessionFacts
}

type sessionFacts struct {
	record   domain.SessionRecord
	cleanup  domain.WorkspaceDisposition
	reviewer bool
	terminal bool
}

type facts struct {
	// claims are all the paths sessions have used, several sessions per path too.
	claims   []claim
	sessions map[domain.SessionID]*sessionFacts
	// byPath maps a worktree path to the session that owns it now.
	byPath    map[string]*sessionFacts
	processes []runningProcess
	// processesUnknown and factsUnknown stop any "yes": something that could
	// hold a worktree in use could not be checked.
	processesUnknown bool
	factsUnknown     bool
}

func (s *Service) measure(ctx context.Context) (Report, error) {
	started := s.deps.Now()
	root := s.worktreeRoot()
	report := Report{
		WorktreeRoot: root,
		Worktrees:    []Worktree{}, Caches: []Item{}, Temp: []Item{}, Data: []Item{}, Leftovers: []Leftover{}, Warnings: []string{},
	}
	warn := func(format string, args ...any) {
		report.Warnings = append(report.Warnings, fmt.Sprintf(format, args...))
	}

	s.step("sessions")
	known, err := s.readFacts(ctx, warn)
	if err != nil {
		return report, err
	}
	// Before any git command runs, so the report does not find its own.
	known.processes, err = s.deps.listProcesses(ctx)
	if err != nil {
		known.processesUnknown = true
		warn("running processes could not be listed: %v", err)
	}

	s.step("worktrees")
	candidates, err := s.findWorktrees(ctx, root, known, warn)
	if err != nil {
		return report, err
	}
	walk := newWalker()
	git := newGitReader(s.deps.onGit)
	for i, c := range candidates {
		s.step(fmt.Sprintf("worktree %d/%d: %s", i+1, len(candidates), filepath.Base(c.path)))
		row, err := s.measureWorktree(ctx, walk, git, known, c)
		if err != nil {
			return report, err
		}
		report.Worktrees = append(report.Worktrees, row)
	}
	for _, dir := range slices.Sorted(maps.Keys(git.blocked)) {
		warn("git state of %s was not read: %s", dir, git.blocked[dir])
	}
	slices.SortStableFunc(report.Worktrees, func(a, b Worktree) int {
		if byProject := strings.Compare(a.ProjectID, b.ProjectID); byProject != 0 {
			return byProject
		}
		return strings.Compare(a.Name, b.Name)
	})

	s.step("caches")
	if err := s.measureOutside(ctx, walk, &report, candidates); err != nil {
		return report, err
	}

	s.step("database")
	if err := s.measureDatabase(ctx, &report, warn); err != nil {
		return report, err
	}
	if volume, err := volumeUsage(s.deps.DataDir); err == nil {
		report.Disk = &volume
	} else {
		warn("free disk space could not be read: %v", err)
	}

	report.Totals = totals(report)
	report.GeneratedAt = s.deps.Now()
	report.DurationMs = report.GeneratedAt.Sub(started).Milliseconds()
	return report, ctx.Err()
}

func (s *Service) worktreeRoot() string { return filepath.Join(s.deps.DataDir, "worktrees") }

func totals(report Report) Totals {
	var t Totals
	for _, w := range report.Worktrees {
		t.Worktrees++
		t.WorktreeBytes += w.Bytes
		t.RebuildableBytes += w.RebuildableBytes
		if !w.Known {
			t.UnknownWorktrees++
			t.UnknownBytes += w.Bytes
		}
		if w.Verdict == VerdictYes {
			t.RemovableBytes += w.Bytes
		}
	}
	for _, item := range report.Caches {
		t.CacheBytes += item.Bytes
	}
	for _, item := range report.Temp {
		t.TempBytes += item.Bytes
	}
	return t
}

// betterOwner prefers an open session, then the latest one, for a path several
// sessions have used.
func betterOwner(current, next *sessionFacts) bool {
	if current == nil {
		return true
	}
	if current.record.IsTerminated != next.record.IsTerminated {
		return current.record.IsTerminated
	}
	return next.record.UpdatedAt.After(current.record.UpdatedAt)
}

func (s *Service) readFacts(ctx context.Context, warn func(string, ...any)) (facts, error) {
	known := facts{sessions: map[domain.SessionID]*sessionFacts{}, byPath: map[string]*sessionFacts{}}
	records, err := s.deps.Store.ListAllSessions(ctx)
	if err != nil {
		return known, fmt.Errorf("list sessions: %w", err)
	}
	ids := make([]domain.SessionID, 0, len(records))
	for _, record := range records {
		ids = append(ids, record.ID)
		known.sessions[record.ID] = &sessionFacts{record: record}
	}
	missing := func(what string, err error) {
		known.factsUnknown = true
		warn("%s could not be read: %v", what, err)
	}
	cleanups, err := s.deps.Store.ListSessionCleanupFactsForSessions(ctx, ids)
	if err != nil {
		warn("cleanup facts could not be read: %v", err)
	}
	for id, cleanup := range cleanups {
		if session := known.sessions[id]; session != nil {
			session.cleanup = cleanup.WorkspaceDisposition
		}
	}
	reviewers, err := s.deps.Store.ListLiveReviewerHandles(ctx)
	if err != nil {
		missing("live reviewers", err)
	}
	for _, reviewer := range reviewers {
		if session := known.sessions[reviewer.SessionID]; session != nil {
			session.reviewer = true
		}
	}
	runs, err := s.deps.Store.ListRunningReviewRuns(ctx)
	if err != nil {
		missing("running reviews", err)
	}
	for _, run := range runs {
		if session := known.sessions[run.SessionID]; session != nil {
			session.reviewer = true
		}
	}

	claim := func(path string, session *sessionFacts) {
		key := pathKey(path)
		if key == "" {
			return
		}
		known.claims = append(known.claims, claim{path: path, session: session})
		if betterOwner(known.byPath[key], session) {
			known.byPath[key] = session
		}
	}
	for _, id := range ids {
		session := known.sessions[id]
		terminals, err := s.deps.Store.SelectShellTerminalsBySessionID(ctx, id)
		if err != nil {
			missing("terminals", err)
		}
		session.terminal = len(terminals) > 0
		claim(session.record.Metadata.WorkspacePath, session)
		// A workspace project's session also owns one worktree per child repo.
		worktrees, err := s.deps.Store.ListSessionWorktrees(ctx, id)
		if err != nil {
			missing("session worktrees", err)
		}
		for _, worktree := range worktrees {
			claim(worktree.WorktreePath, session)
		}
		if err := ctx.Err(); err != nil {
			return known, err
		}
	}
	return known, nil
}

// findWorktrees lists every directory under the worktree root and every linked
// git worktree of every project.
func (s *Service) findWorktrees(ctx context.Context, root string, known facts, warn func(string, ...any)) ([]*candidate, error) {
	var candidates []*candidate
	byPath := map[string]*candidate{}
	add := func(c *candidate) {
		byPath[pathKey(c.path)] = c
		candidates = append(candidates, c)
	}

	for _, project := range subdirectories(root) {
		if filepath.Base(project) == discardedDir {
			continue
		}
		for _, dir := range worktreeDirs(project, known, 0) {
			add(&candidate{path: dir, projectID: filepath.Base(project)})
		}
	}

	projects, err := s.deps.Store.ListProjects(ctx)
	if err != nil {
		return nil, fmt.Errorf("list projects: %w", err)
	}
	rootKey := pathKey(resolved(root))
	for _, project := range projects {
		repos := []string{project.Path}
		if project.Kind.WithDefault() == domain.ProjectKindWorkspace {
			children, err := s.deps.Store.ListWorkspaceRepos(ctx, project.ID)
			if err != nil {
				warn("repositories of %s could not be listed: %v", project.ID, err)
			}
			for _, child := range children {
				repos = append(repos, filepath.Join(project.Path, filepath.FromSlash(child.RelativePath)))
			}
		}
		for _, repo := range repos {
			if project.Kind.WithDefault() == domain.ProjectKindScratch {
				continue
			}
			// Without its own .git, git would work in whatever repository
			// surrounds the project's path.
			if !hasGit(repo) {
				warn("git worktrees of %s could not be listed: %s is not a git checkout", project.ID, repo)
				continue
			}
			records, err := gitworktree.ListWorktrees(ctx, repo)
			if err != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				warn("git worktrees of %s could not be listed: %v", project.ID, err)
				continue
			}
			for i, record := range records {
				// The first record is the main checkout: the user's own.
				if i == 0 || record.Bare || pathKey(record.Path) == pathKey(repo) {
					continue
				}
				path := filepath.FromSlash(record.Path)
				key := pathKey(underRoot(path, root, rootKey))
				if existing := byPath[key]; existing != nil {
					existing.record, existing.repo, existing.projectID = &record, repo, project.ID
					continue
				}
				if parent := containing(candidates, key); parent != nil {
					record.Path = path
					parent.nested = append(parent.nested, listedWorktree{WorktreeEntry: record, repo: repo})
					continue
				}
				add(&candidate{
					path: underRoot(path, root, rootKey), projectID: project.ID,
					outside: !within(key, pathKey(root)), record: &record, repo: repo,
				})
			}
		}
	}
	return candidates, nil
}

// resolved follows links in path's own spelling, so two names of one directory
// compare equal.
func resolved(path string) string {
	if target, err := filepath.EvalSymlinks(path); err == nil {
		return target
	}
	return path
}

// underRoot rewrites a path git reports (links resolved) to the spelling the
// worktree root uses.
func underRoot(path, root, resolvedRootKey string) string {
	full := resolved(path)
	if key := pathKey(full); within(key, resolvedRootKey) {
		rel, err := filepath.Rel(resolved(root), full)
		if err == nil {
			return filepath.Join(root, rel)
		}
	}
	return path
}

func containing(candidates []*candidate, key string) *candidate {
	for _, c := range candidates {
		if within(key, pathKey(c.path)) {
			return c
		}
	}
	return nil
}

// subdirectories lists dir's real directories, never links.
func subdirectories(dir string) []string {
	entries, err := listDir(dir)
	if err != nil {
		return nil
	}
	var dirs []string
	for _, entry := range entries {
		if entry.dir && !entry.link {
			dirs = append(dirs, filepath.Join(dir, entry.name))
		}
	}
	slices.Sort(dirs)
	return dirs
}

func hasGit(dir string) bool {
	_, err := os.Lstat(filepath.Join(dir, ".git"))
	return err == nil
}

// worktreeDirs finds the rows under one project directory. A grouping directory
// (such as "orchestrator") holds only directories and is looked into.
func worktreeDirs(dir string, known facts, depth int) []string {
	var found []string
	for _, child := range subdirectories(dir) {
		if depth < 2 && isGroup(child, known) {
			found = append(found, worktreeDirs(child, known, depth+1)...)
			continue
		}
		found = append(found, child)
	}
	return found
}

func isGroup(dir string, known facts) bool {
	if hasGit(dir) || known.byPath[pathKey(dir)] != nil {
		return false
	}
	entries, err := listDir(dir)
	if err != nil {
		return false
	}
	worktrees := false
	for _, entry := range entries {
		if !entry.dir || entry.link {
			return false
		}
		child := filepath.Join(dir, entry.name)
		worktrees = worktrees || hasGit(child) || known.byPath[pathKey(child)] != nil
	}
	return worktrees
}

func (s *Service) measureWorktree(ctx context.Context, walk *walker, git *gitReader, known facts, c *candidate) (Worktree, error) {
	row := Worktree{
		Path: c.path, Name: filepath.Base(c.path), ProjectID: c.projectID, Outside: c.outside,
		Rebuildable: []SizePart{}, Live: []string{}, Processes: []string{}, LocalFiles: []string{},
		Git: GitState{Status: GitNone}, PullRequests: []PullRequestState{},
	}
	missing := c.record != nil && c.record.Prunable
	if _, err := os.Lstat(c.path); os.IsNotExist(err) {
		missing = true
	}

	usage, err := walk.walk(ctx, c.path, walkOptions{worktree: true})
	if err != nil {
		return row, err
	}
	row.Bytes, row.SizeUnknown = usage.bytes, usage.unreadable > 0

	if !missing && (hasGit(c.path) || c.record != nil) {
		var mergedHeads []string
		row.PullRequests, row.PRStatus, mergedHeads = s.pullRequests(ctx, known, c)

		// roots maps each repository inside the tree to whether git may run there;
		// checked holds the directories whose state was asked for.
		roots, checked := map[string]bool{}, map[string]bool{}
		read := func(rel, dir, repo string) GitState {
			checked[pathKey(resolved(dir))] = true
			if err := listedTrust(repo, dir); err != nil {
				git.block(dir, err.Error())
				roots[rel] = false
				return GitState{Status: GitUnknown, UnpushedUnknown: true}
			}
			roots[rel] = true
			return git.state(ctx, dir, mergedHeads)
		}
		row.Git = read("", c.path, c.repo)
		for _, nested := range c.nested {
			rel, err := filepath.Rel(resolved(c.path), resolved(nested.Path))
			if err != nil {
				continue
			}
			row.Git = worseGit(row.Git, read(filepath.ToSlash(rel), nested.Path, nested.repo))
			row.Git.Locked = row.Git.Locked || nested.Locked
		}
		// Work of its own that no listing led to would go with the directory.
		for _, dir := range ownRepositories(c.path, usage.repos, known.claims) {
			if !checked[pathKey(resolved(dir))] {
				git.block(c.path, "nothing checked the repository in "+dir)
				row.Git = worseGit(row.Git, GitState{Status: GitUnknown, UnpushedUnknown: true})
			}
		}
		if c.record != nil {
			row.Git.Locked = row.Git.Locked || c.record.Locked
		}
		found, err := git.classify(ctx, c.path, roots, usage.buckets, usage.localFiles)
		if err != nil {
			row.Git.Status = GitUnknown
		}
		// What git does not confirm rebuildable is opened like any other file.
		for _, rel := range found.rejected {
			unreadable, err := walk.unreadableFiles(ctx, filepath.Join(c.path, filepath.FromSlash(rel)))
			if err != nil {
				return row, err
			}
			row.SizeUnknown = row.SizeUnknown || unreadable > 0
		}
		for _, part := range found.parts {
			row.RebuildableBytes += part.Bytes
		}
		row.Rebuildable = append(row.Rebuildable, found.parts...)
		row.ownFiles, row.PackageFiles = len(found.own) > 0, len(found.packaged)
		// The ones that block come first, so the cap does not drop them.
		files := slices.Concat(found.own, found.packaged)
		row.LocalFiles = append(row.LocalFiles, files[:min(len(files), maxLocalFiles)]...)
		if err := ctx.Err(); err != nil {
			return row, err
		}
	}

	s.attribute(&row, known, c, usage.newest)
	row.Verdict, row.Rule = verdict(row, missing, known)
	row.keep = s.removalBlock(ctx, known, c, row)
	row.removable = row.keep == ""
	return row, ctx.Err()
}

// ownRepositories are the directories inside tree that hold, or held for a
// session, a repository of their own and still exist.
func ownRepositories(tree string, repos []string, claims []claim) []string {
	var dirs []string
	for _, rel := range repos {
		dirs = append(dirs, filepath.Join(tree, filepath.FromSlash(rel)))
	}
	self := pathKey(resolved(tree))
	for _, c := range claims {
		key := pathKey(resolved(c.path))
		if key == self || !within(key, self) {
			continue
		}
		if _, err := os.Lstat(c.path); !errors.Is(err, fs.ErrNotExist) {
			dirs = append(dirs, c.path)
		}
	}
	return dirs
}

// listedTrust is trustWorktree for a directory that no project may list at all.
func listedTrust(repo, dir string) error {
	if repo == "" {
		return errors.New("no registered project lists it as a worktree")
	}
	return trustWorktree(repo, dir)
}

// pullRequests are those AO recorded for the directory's session. A directory
// AO does not know has none, so it is never safe to remove.
func (s *Service) pullRequests(ctx context.Context, known facts, c *candidate) ([]PullRequestState, PRStatus, []string) {
	session := known.byPath[pathKey(c.path)]
	if session == nil {
		return storedPulls(nil)
	}
	recorded, err := s.deps.Store.ListPRsBySession(ctx, session.record.ID)
	if err != nil {
		return []PullRequestState{}, PRUnknown, nil
	}
	return storedPulls(recorded)
}

// contents is what git says about a tree's build directories and settings files.
type contents struct {
	parts []SizePart
	// own are the git-ignored settings files that would be lost; packaged are
	// those shipped inside a package of a node_modules git confirms rebuildable.
	own, packaged []string
	// rejected are the build-named directories git does not confirm rebuildable.
	rejected []string
}

// classify returns the rebuildable sizes (git-ignored build directories) and the
// git-ignored settings files. roots are the repositories inside the tree, ""
// being the tree itself, each with whether git may run there; each path is asked
// of its closest one.
func (g *gitReader) classify(ctx context.Context, tree string, roots map[string]bool, buckets []bucket, localFiles []string) (contents, error) {
	closest := func(rel string) (root, inner string) {
		inner = rel
		for candidate := range roots {
			if candidate != "" && strings.HasPrefix(rel, candidate+"/") && len(candidate) > len(root) {
				root, inner = candidate, rel[len(candidate)+1:]
			}
		}
		return root, inner
	}
	paths := map[string][]string{}
	for _, b := range buckets {
		root, inner := closest(b.rel)
		paths[root] = append(paths[root], inner)
	}
	for _, file := range localFiles {
		root, inner := closest(file)
		paths[root] = append(paths[root], inner)
	}
	ignored := map[string]bool{}
	var failed error
	for root, inner := range paths {
		if !roots[root] {
			continue
		}
		found, err := g.ignored(ctx, filepath.Join(tree, filepath.FromSlash(root)), inner)
		if err != nil {
			failed = err
			continue
		}
		for path := range found {
			if root != "" {
				path = root + "/" + path
			}
			ignored[path] = true
		}
	}

	sizes := map[string]int64{}
	var modules []string
	result := contents{parts: []SizePart{}}
	for _, b := range buckets {
		if !ignored[b.rel] {
			if root, _ := closest(b.rel); roots[root] {
				result.rejected = append(result.rejected, b.rel)
			}
			continue
		}
		name := b.rel[strings.LastIndexByte(b.rel, '/')+1:]
		sizes[name] += b.bytes
		if name == "node_modules" {
			modules = append(modules, b.rel+"/")
		}
	}
	for _, name := range rebuildableNames {
		if size, ok := sizes[name]; ok {
			result.parts = append(result.parts, SizePart{Name: name, Bytes: size})
		}
	}
	for _, file := range localFiles {
		switch {
		case !ignored[file]:
		case slices.ContainsFunc(modules, func(dir string) bool { return inPackage(dir, file) }):
			result.packaged = append(result.packaged, file)
		default:
			result.own = append(result.own, file)
		}
	}
	slices.Sort(result.own)
	slices.Sort(result.packaged)
	return result, failed
}

// inPackage reports whether file lies inside a package of the node_modules
// directory dir: dir/<pkg>/... or dir/@scope/<pkg>/... A file placed in dir
// itself, or under a dot directory such as .cache, is not.
func inPackage(dir, file string) bool {
	rest, found := strings.CutPrefix(file, dir)
	if !found || strings.HasPrefix(rest, ".") {
		return false
	}
	parts := strings.Split(rest, "/")
	if strings.HasPrefix(rest, "@") {
		return len(parts) > 2
	}
	return len(parts) > 1
}

// worseGit combines two repositories of one directory, keeping whatever stands
// in the way.
func worseGit(a, b GitState) GitState {
	rank := map[GitStatus]int{GitNone: 0, GitClean: 1, GitDirty: 2, GitUnknown: 3}
	if rank[b.Status] > rank[a.Status] {
		a.Status = b.Status
	}
	a.Changed += b.Changed
	a.Untracked += b.Untracked
	a.Unpushed += b.Unpushed
	a.Detached = a.Detached || b.Detached
	a.Locked = a.Locked || b.Locked
	a.UnpushedUnknown = a.UnpushedUnknown || b.UnpushedUnknown
	a.inMergedPR = a.inMergedPR && b.inMergedPR
	return a
}

func sessionState(record domain.SessionRecord) string {
	switch {
	case record.IsTerminated:
		return "terminated"
	case record.HibernatedAt != nil:
		return "hibernated"
	}
	return string(record.Activity.State)
}

func sessionActivity(record domain.SessionRecord) time.Time {
	if !record.Activity.LastActivityAt.IsZero() {
		return record.Activity.LastActivityAt
	}
	return record.UpdatedAt
}

// likelyOwner matches a directory AO does not know to the session it was
// probably made by: `proj-34-fix` or a branch under `ao/proj-34/` is proj-34's.
func likelyOwner(known facts, projectID, name, branch string) *sessionFacts {
	var best *sessionFacts
	var bestLength int
	name, branch = strings.ToLower(name), strings.ToLower(branch)
	for id, session := range known.sessions {
		key := strings.ToLower(string(id))
		if string(session.record.ProjectID) != projectID || len(key) <= bestLength {
			continue
		}
		named := name == key || strings.HasPrefix(name, key+"-") || strings.HasPrefix(name, key+"_") || strings.HasPrefix(name, key+".")
		if named || strings.Contains("/"+branch+"/", "/"+key+"/") {
			best, bestLength = session, len(key)
		}
	}
	return best
}

// attribute fills in who the directory belongs to and what is running in it.
func (s *Service) attribute(row *Worktree, known facts, c *candidate, newest time.Time) {
	key := pathKey(c.path)
	session := known.byPath[key]
	var last time.Time
	if session != nil {
		record := session.record
		row.Known = true
		row.SessionID, row.SessionName = string(record.ID), record.DisplayName
		row.SessionState = sessionState(record)
		row.Orchestrator = record.Kind == domain.KindOrchestrator
		row.WorkspaceCleanup = string(session.cleanup)
		if record.ProjectID != "" {
			row.ProjectID = string(record.ProjectID)
		}
		last = sessionActivity(record)
	} else {
		branch := row.Git.Branch
		if owner := likelyOwner(known, row.ProjectID, row.Name, branch); owner != nil {
			row.OwnerSessionID, row.OwnerSessionName = string(owner.record.ID), owner.record.DisplayName
			row.OwnerState = sessionState(owner.record)
		}
		last = newest
	}
	if !last.IsZero() {
		row.LastActivity = &last
	}
	// A session's agent, reviewer and terminals run in its directory, whichever
	// of the sessions that used it is named above. An unknown directory is only
	// in use if a process is found there.
	var agent, reviewer, terminal bool
	for _, claimed := range known.claims {
		if !within(pathKey(claimed.path), key) {
			continue
		}
		record := claimed.session.record
		agent = agent || (!record.IsTerminated && record.HibernatedAt == nil && record.Activity.State != domain.ActivityExited)
		reviewer = reviewer || claimed.session.reviewer
		terminal = terminal || claimed.session.terminal
		row.otherOpen = row.otherOpen || (!record.IsTerminated && claimed.session != session)
	}
	if agent {
		row.Live = append(row.Live, "agent")
	}
	if reviewer {
		row.Live = append(row.Live, "reviewer")
	}
	if terminal {
		row.Live = append(row.Live, "terminal")
	}
	row.Processes = processesUsing(known.processes, key, os.Getpid())
	if len(row.Processes) > 0 {
		row.Live = append(row.Live, "process")
	}
}

// verdict applies the rules in order; the first that matches decides.
func verdict(row Worktree, missing bool, known facts) (Verdict, Rule) {
	no := func(rule Rule) (Verdict, Rule) { return VerdictNo, rule }
	unknown := func(rule Rule) (Verdict, Rule) { return VerdictUnknown, rule }
	open := row.Known && row.SessionState != "terminated"
	live := func(what string) bool { return slices.Contains(row.Live, what) }
	switch {
	case missing:
		return unknown(RuleMissing)
	case open && row.Orchestrator:
		return no(RuleOrchestrator)
	case live("agent"):
		return no(RuleLiveAgent)
	// A reviewer is kept for an open session on purpose; what the user can act on
	// is the session, whose end also stops the reviewer.
	case live("reviewer") && open:
		return no(RuleSessionOpen)
	case live("reviewer"):
		return no(RuleReviewer)
	case live("terminal"):
		return no(RuleTerminal)
	case live("process"):
		return no(RuleProcess)
	case open || row.otherOpen:
		return no(RuleSessionOpen)
	case !row.Known && row.OwnerSessionID != "" && row.OwnerState != "terminated":
		return no(RuleOwnerOpen)
	case row.Git.Locked:
		return no(RuleGitLocked)
	case row.Git.Status == GitNone:
		return unknown(RuleNotAWorktree)
	case row.Git.Status == GitUnknown:
		return unknown(RuleGitUnknown)
	case row.Git.Changed > 0:
		return no(RuleChanged)
	case row.Git.Untracked > 0:
		return no(RuleUntracked)
	case row.Git.Detached:
		return no(RuleDetached)
	case row.Git.UnpushedUnknown:
		return unknown(RuleRemoteUnknown)
	case row.Git.Unpushed > 0:
		return no(RuleUnpushed)
	case row.PRStatus == PRNotMerged:
		return no(RulePRNotMerged)
	case row.PRStatus == PRNone:
		return no(RuleNoPR)
	case row.ownFiles:
		return no(RuleLocalFiles)
	case row.SizeUnknown:
		return unknown(RuleUnreadable)
	case row.PRStatus != PRMerged:
		return unknown(RulePRUnknown)
	case !row.Git.inMergedPR:
		return unknown(RuleNotInMergedPR)
	case known.processesUnknown || known.factsUnknown:
		return unknown(RuleFactsUnknown)
	// Last, so that it counts what nothing else holds back.
	case row.PackageFiles > 0:
		return no(RulePackageFiles)
	}
	return VerdictYes, ""
}
