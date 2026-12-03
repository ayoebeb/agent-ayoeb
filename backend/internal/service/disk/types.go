// Package disk measures where AO's disk space goes, and cleans up what the user
// asks it to. The report only reads. Only an applied cleanup plan removes
// anything (see clean.go).
package disk

import "time"

// Verdict answers whether a whole worktree directory could go.
type Verdict string

// Verdicts. Unknown is never to be treated as safe.
const (
	VerdictYes     Verdict = "yes"
	VerdictNo      Verdict = "no"
	VerdictUnknown Verdict = "unknown"
)

// Rule names the first reason a worktree may not go, or cannot be judged.
type Rule string

// Rules, in the order they are applied.
const (
	RuleMissing       Rule = "missing"
	RuleOrchestrator  Rule = "orchestrator"
	RuleLiveAgent     Rule = "live_agent"
	RuleReviewer      Rule = "reviewer"
	RuleTerminal      Rule = "terminal"
	RuleProcess       Rule = "process"
	RuleSessionOpen   Rule = "session_open"
	RuleOwnerOpen     Rule = "owner_open"
	RuleGitLocked     Rule = "locked"
	RuleNotAWorktree  Rule = "not_a_worktree"
	RuleGitUnknown    Rule = "git_unknown"
	RuleChanged       Rule = "changed"
	RuleUntracked     Rule = "untracked"
	RuleDetached      Rule = "detached"
	RuleRemoteUnknown Rule = "remote_unknown"
	RuleUnpushed      Rule = "unpushed"
	RuleLocalFiles    Rule = "local_files"
	RulePackageFiles  Rule = "package_files"
	RulePRNotMerged   Rule = "pr_not_merged"
	RuleNoPR          Rule = "no_pr"
	RulePRUnknown     Rule = "pr_unknown"
	RuleNotInMergedPR Rule = "not_in_merged_pr"
	RuleUnreadable    Rule = "unreadable"
	RuleFactsUnknown  Rule = "facts_unknown"
)

// GitStatus is the state of a worktree's files.
type GitStatus string

// Git statuses. None marks a directory that is not a git worktree.
const (
	GitClean   GitStatus = "clean"
	GitDirty   GitStatus = "dirty"
	GitUnknown GitStatus = "unknown"
	GitNone    GitStatus = "none"
)

// GitState is what git says about a worktree.
type GitState struct {
	Status    GitStatus `json:"status" enum:"clean,dirty,unknown,none"`
	Branch    string    `json:"branch,omitempty"`
	Detached  bool      `json:"detached"`
	Locked    bool      `json:"locked"`
	Changed   int       `json:"changed" description:"Tracked files with uncommitted changes."`
	Untracked int       `json:"untracked"`
	Unpushed  int       `json:"unpushed" description:"Commits on HEAD that are in no remote-tracking ref and no merged pull request."`
	// UnpushedUnknown is set when git could not tell; Unpushed is then
	// meaningless.
	UnpushedUnknown bool `json:"unpushedUnknown"`
	// inMergedPR is set when HEAD is, or is contained in, the head of a merged
	// pull request of the session.
	inMergedPR bool
}

// PRStatus sums up a worktree's pull requests. Only merged lets it go.
type PRStatus string

// PR statuses. Closed without merge is not merged.
const (
	PRMerged    PRStatus = "merged"
	PRNotMerged PRStatus = "not_merged"
	PRNone      PRStatus = "none"
	PRUnknown   PRStatus = "unknown"
)

// PullRequestState is one pull request of a session, as AO last saw it.
type PullRequestState struct {
	Number int    `json:"number"`
	URL    string `json:"url"`
	State  string `json:"state" enum:"merged,open,closed"`
}

// SizePart is one kind of rebuildable directory inside a worktree.
type SizePart struct {
	Name  string `json:"name"`
	Bytes int64  `json:"bytes"`
}

// Worktree is one directory under AO's worktree root, or one git worktree of a
// project anywhere on disk.
type Worktree struct {
	Path      string `json:"path"`
	Name      string `json:"name"`
	ProjectID string `json:"projectId"`
	// Outside marks a git worktree that lives outside AO's worktree root.
	Outside bool `json:"outside"`
	// Known is false when no session record points at this directory.
	Known            bool   `json:"known"`
	SessionID        string `json:"sessionId,omitempty"`
	SessionName      string `json:"sessionName,omitempty"`
	SessionState     string `json:"sessionState,omitempty" description:"Activity state of the session, hibernated or terminated."`
	Orchestrator     bool   `json:"orchestrator"`
	WorkspaceCleanup string `json:"workspaceCleanup,omitempty"`
	// OwnerSessionID is the likely owner of an unknown directory, matched by name.
	OwnerSessionID   string     `json:"ownerSessionId,omitempty"`
	OwnerSessionName string     `json:"ownerSessionName,omitempty"`
	OwnerState       string     `json:"ownerState,omitempty"`
	Bytes            int64      `json:"bytes"`
	RebuildableBytes int64      `json:"rebuildableBytes" description:"Git-ignored node_modules, bin, obj, .next and dist."`
	Rebuildable      []SizePart `json:"rebuildable"`
	// SizeUnknown is set when something could not be read; the sizes are then a
	// lower bound.
	SizeUnknown bool     `json:"sizeUnknown"`
	Live        []string `json:"live" description:"What is running here: agent, reviewer, terminal, process."`
	Processes   []string `json:"processes"`
	Git         GitState `json:"git"`
	LocalFiles  []string `json:"localFiles" description:"Git-ignored .env, local settings and database files."`
	// PackageFiles counts those of them shipped inside a package of a
	// node_modules that git confirms is ignored with nothing tracked.
	PackageFiles int        `json:"packageFiles,omitempty" description:"Ignored settings files shipped inside packages of node_modules."`
	LastActivity *time.Time `json:"lastActivity,omitempty"`
	// PullRequests are those AO recorded for the session.
	PullRequests []PullRequestState `json:"pullRequests"`
	PRStatus     PRStatus           `json:"prStatus,omitempty" enum:"merged,not_merged,none,unknown"`
	Verdict      Verdict            `json:"verdict" enum:"yes,no,unknown"`
	Rule         Rule               `json:"rule,omitempty" enum:"missing,orchestrator,live_agent,reviewer,terminal,process,session_open,owner_open,locked,not_a_worktree,git_unknown,changed,untracked,detached,remote_unknown,unpushed,pr_not_merged,no_pr,local_files,unreadable,pr_unknown,not_in_merged_pr,facts_unknown,package_files"`

	// ownFiles is set when an ignored settings file is not a package's own.
	ownFiles bool
	// otherOpen is set when a session other than the one named has not ended.
	otherOpen bool
	// removable is set when a cleanup may take the whole directory; keep says
	// why it may not. The zero value keeps it.
	removable bool
	keep      string
}

// Item is a measured directory or file outside the worktrees.
type Item struct {
	// Key identifies what this is, for a client to label it.
	Key   string `json:"key"`
	Path  string `json:"path"`
	Bytes int64  `json:"bytes"`
	// SizeUnknown is set when something could not be read.
	SizeUnknown bool `json:"sizeUnknown"`
}

// Table is one of the database's biggest tables.
type Table struct {
	Name string `json:"name"`
	Rows int64  `json:"rows"`
	// ApproxBytes is estimated from a sample of rows, without indexes.
	ApproxBytes int64 `json:"approxBytes"`
}

// Database describes ao.db.
type Database struct {
	Path  string `json:"path"`
	Bytes int64  `json:"bytes"`
	// FreeBytes is space inside the file that holds no data.
	FreeBytes int64   `json:"freeBytes"`
	Tables    []Table `json:"tables"`
	// Unknown is set when the tables could not be read.
	Unknown bool `json:"unknown"`
}

// Volume is the disk that holds AO's data directory.
type Volume struct {
	TotalBytes int64 `json:"totalBytes"`
	FreeBytes  int64 `json:"freeBytes"`
}

// Totals sums the report.
type Totals struct {
	Worktrees        int   `json:"worktrees"`
	WorktreeBytes    int64 `json:"worktreeBytes"`
	RebuildableBytes int64 `json:"rebuildableBytes"`
	UnknownWorktrees int   `json:"unknownWorktrees" description:"Directories no session record points at."`
	UnknownBytes     int64 `json:"unknownBytes"`
	RemovableBytes   int64 `json:"removableBytes" description:"Size of the worktrees whose verdict is yes."`
	CacheBytes       int64 `json:"cacheBytes"`
	TempBytes        int64 `json:"tempBytes"`
}

// Report is one finished measurement. Files shared through hardlinks are counted
// once across the whole report, for the first directory that holds them.
type Report struct {
	GeneratedAt  time.Time  `json:"generatedAt"`
	DurationMs   int64      `json:"durationMs"`
	WorktreeRoot string     `json:"worktreeRoot"`
	Totals       Totals     `json:"totals"`
	Worktrees    []Worktree `json:"worktrees"`
	Caches       []Item     `json:"caches"`
	Temp         []Item     `json:"temp"`
	Data         []Item     `json:"data"`
	// Leftovers are old temp folders, listed only (`ao disk --temp`).
	Leftovers []Leftover `json:"leftovers"`
	Database  *Database  `json:"database,omitempty"`
	Disk      *Volume    `json:"disk,omitempty"`
	// Warnings name what the report could not look at.
	Warnings []string `json:"warnings"`
}

// State is the report service as a client sees it.
type State struct {
	Running   bool       `json:"running"`
	StartedAt *time.Time `json:"startedAt,omitempty"`
	// Step says what is being measured while running.
	Step string `json:"step,omitempty"`
	// Error is why the last run produced no report.
	Error  string  `json:"error,omitempty"`
	Report *Report `json:"report,omitempty"`
}
