package disk

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/diskguard"
)

// Old leftovers are only ever listed here: each one says what a cleanup would do
// with it, and why it would keep it. Of these, only the Go build cache is in the
// cleanup that exists (clean.go); the temp folders and the log are not.

// daemonLogListBytes is the size from which daemon.log and daemon.log.1 are listed.
const daemonLogListBytes = 50 << 20

// daemonLogOlderSuffix names the one older daemon log the desktop app keeps
// (frontend/src/main/daemon-log-rotation.ts).
const daemonLogOlderSuffix = ".1"

// leftoverAge is how long a leftover must have been untouched to be listed.
const leftoverAge = 7 * 24 * time.Hour

// LeftoverKind says what made a leftover.
type LeftoverKind string

// The kinds of leftover the report lists.
const (
	LeftoverClaudeScratch LeftoverKind = "claude_scratch"
	LeftoverCloneOrCache  LeftoverKind = "clone_or_cache"
	LeftoverTestFolder    LeftoverKind = "test_folder"
	LeftoverSessionTemp   LeftoverKind = "session_temp"
	LeftoverDaemonLog     LeftoverKind = "daemon_log"
	LeftoverGoCache       LeftoverKind = "go_cache"
)

// Cleanup is what a cleanup would do with a leftover.
type Cleanup string

// The answers a cleanup would give.
const (
	CleanupWouldRemove Cleanup = "would_remove"
	CleanupKept        Cleanup = "kept"
)

// Leftover is a folder or file that takes disk space, why it is listed, and what
// a cleanup would do with it.
type Leftover struct {
	Kind        LeftoverKind `json:"kind"`
	Path        string       `json:"path"`
	Bytes       int64        `json:"bytes"`
	SizeUnknown bool         `json:"sizeUnknown"`
	LastChanged *time.Time   `json:"lastChanged,omitempty"`
	SessionID   string       `json:"sessionId,omitempty"`
	Reason      string       `json:"reason"`
	// Cleanup is would_remove only when every check passes; otherwise it is kept
	// and KeptBecause says which one failed.
	Cleanup     Cleanup `json:"cleanup" enum:"would_remove,kept"`
	KeptBecause string  `json:"keptBecause,omitempty"`
}

var (
	// cloneOrCacheName matches the clones and build caches agents leave in the
	// temp folder: ao-go, ao18-gocache, ao-lintclone, ao7-main.
	cloneOrCacheName = regexp.MustCompile(`(?i)^ao\d*[-_](go|main|.*(clone|cache))$`)
	uuidName         = regexp.MustCompile(`(?i)^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
)

// tempLeftovers collects candidates from the ao-* entries measureTemp walks.
type tempLeftovers struct {
	now        time.Time
	listed     []Leftover
	smallCount int
	small      Leftover
}

func (t *tempLeftovers) add(path, name string, item Item, changed time.Time) {
	known := cloneOrCacheName.MatchString(name)
	age := t.now.Sub(changed)
	leftover := Leftover{
		Kind: LeftoverTestFolder, Path: path, Bytes: item.Bytes, SizeUnknown: item.SizeUnknown, LastChanged: &changed,
		Reason: fmt.Sprintf("ao-* leftover, unchanged for %d days", days(age)),
	}
	switch {
	case known:
		leftover.Kind = LeftoverCloneOrCache
		leftover.Reason = fmt.Sprintf("clone or cache an agent made; AO never removes it. Unchanged for %d days; check nothing uses it", days(age))
	case age < leftoverAge:
		return
	case item.Bytes < smallTempBytes:
		t.smallCount++
		t.small.Bytes += item.Bytes
		t.small.SizeUnknown = t.small.SizeUnknown || item.SizeUnknown
		return
	}
	t.listed = append(t.listed, leftover)
}

func (t *tempLeftovers) all(tempDir string) []Leftover {
	if t.smallCount == 0 {
		return t.listed
	}
	small := t.small
	small.Kind, small.Path = LeftoverTestFolder, filepath.Join(tempDir, "ao-*")
	small.Reason = fmt.Sprintf("%d small ao-* folders and files, each unchanged for over %d days", t.smallCount, days(leftoverAge))
	return append(t.listed, small)
}

func days(d time.Duration) int { return max(int(d/(24*time.Hour)), 0) }

// sessionIndex is what AO's records say about who a temp folder belongs to.
type sessionIndex struct {
	// ended maps an agent session id to the ended AO session that had it, and
	// open holds those an open session still carries. open wins.
	ended map[string]string
	open  map[string]bool
	// endedIDs are the AO ids of ended sessions.
	endedIDs map[string]bool
}

func (s *Service) sessionIndex(ctx context.Context) (sessionIndex, error) {
	index := sessionIndex{ended: map[string]string{}, open: map[string]bool{}, endedIDs: map[string]bool{}}
	records, err := s.deps.Store.ListAllSessions(ctx)
	if err != nil {
		return index, err
	}
	for _, rec := range records {
		if rec.IsTerminated {
			index.endedIDs[string(rec.ID)] = true
		}
		for _, id := range []string{rec.Metadata.AgentSessionID, rec.Metadata.ProviderConversationID} {
			switch {
			case id == "":
			case rec.IsTerminated:
				index.ended[id] = string(rec.ID)
			default:
				index.open[id] = true
			}
		}
	}
	return index, nil
}

// measureLeftovers adds the ended sessions' Claude scratch folders and the
// session temp folders that outlived their session.
func (s *Service) measureLeftovers(ctx context.Context, walk *walker, report *Report, found []Leftover) error {
	index, err := s.sessionIndex(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		report.Warnings = append(report.Warnings, "old scratch folders were not matched to sessions: "+err.Error())
	}
	now := s.deps.Now()

	unmatched := 0
	root := filepath.Join(s.deps.TempDir, "claude")
	for _, project := range subDirs(root) {
		for _, scratch := range subDirs(filepath.Join(root, project.name)) {
			if !uuidName.MatchString(scratch.name) || index.open[scratch.name] {
				continue
			}
			session, known := index.ended[scratch.name]
			if !known {
				if now.Sub(scratch.modTime) >= leftoverAge {
					unmatched++
				}
				continue
			}
			path := filepath.Join(root, project.name, scratch.name)
			usage, err := walk.walk(ctx, path, walkOptions{})
			if err != nil {
				return err
			}
			changed := latest(scratch.modTime, usage.newest)
			if now.Sub(changed) < leftoverAge {
				continue
			}
			found = append(found, Leftover{
				Kind: LeftoverClaudeScratch, Path: path, Bytes: usage.bytes, SizeUnknown: usage.unreadable > 0,
				LastChanged: &changed, SessionID: session,
				Reason: fmt.Sprintf("Claude scratch folder of ended session %s, unchanged for %d days", session, days(now.Sub(changed))),
			})
		}
	}
	if unmatched > 0 {
		report.Warnings = append(report.Warnings, fmt.Sprintf(
			"%d old Claude scratch folders belong to no session AO knows (they may be yours, started outside AO) and are not listed", unmatched))
	}

	sessionTemp := filepath.Join(s.deps.DataDir, "temp")
	for _, entry := range subDirs(sessionTemp) {
		if !index.endedIDs[entry.name] {
			continue
		}
		path := filepath.Join(sessionTemp, entry.name)
		usage, err := walk.walk(ctx, path, walkOptions{})
		if err != nil {
			return err
		}
		changed := latest(entry.modTime, usage.newest)
		found = append(found, Leftover{
			Kind: LeftoverSessionTemp, Path: path, Bytes: usage.bytes, SizeUnknown: usage.unreadable > 0,
			LastChanged: &changed, SessionID: entry.name,
			Reason: "temp folder of an ended session that was not removed (it was in use, holds a git checkout, or the session ended on its own); check it for work before removing",
		})
	}

	// The desktop app keeps daemon.log under a size limit by moving it to
	// daemon.log.1 (one older log, replaced at the next rotation). Either file is
	// listed once it is large, with its size, so a big log from before the limit
	// (now daemon.log.1) stays visible; only the user removes or trims them.
	logPath := s.daemonLogPath()
	for _, log := range []struct{ path, reason string }{
		{logPath, "daemon.log is larger than the desktop app's size limit; it is moved aside the next time the daemon starts. AO does not remove it. Stop AO and remove it yourself if you do not need the old lines"},
		{logPath + daemonLogOlderSuffix, "daemon.log.1 is the older daemon log the desktop app keeps when daemon.log grows past its size limit; the next rotation replaces it. AO does not remove it. Remove it yourself if you do not need the old lines"},
	} {
		if info, err := os.Lstat(log.path); err == nil && info.Mode().IsRegular() && info.Size() >= daemonLogListBytes {
			changed := info.ModTime()
			found = append(found, Leftover{
				Kind: LeftoverDaemonLog, Path: log.path, Bytes: info.Size(), LastChanged: &changed, Reason: log.reason,
			})
		}
	}

	if cache, ok := s.goCacheLeftover(ctx, report); ok {
		found = append(found, cache)
	}
	s.judge(ctx, found)
	slices.SortStableFunc(found, func(a, b Leftover) int { return int(min(max(b.Bytes-a.Bytes, -1), 1)) })
	report.Leftovers = append(report.Leftovers, found...)
	return nil
}

// daemonLogPath is the log the desktop app writes: always ~/.ao/daemon.log,
// whatever AO_DATA_DIR says (frontend/src/main.ts opens it from the home folder).
func (s *Service) daemonLogPath() string {
	return filepath.Join(s.deps.HomeDir, ".ao", "daemon.log")
}

// judge sets, for each leftover, what a cleanup would do with it. Nothing is
// changed on disk. A folder would go only if AO made it (a session temp folder)
// or it is an old scratch or test folder, and it holds no git checkout, .env or
// local settings file, link or junction, and can be read in full. Whatever
// cannot be told is kept.
func (s *Service) judge(ctx context.Context, found []Leftover) {
	for i := range found {
		l := &found[i]
		if l.Kind == LeftoverGoCache {
			continue // judged against its limit
		}
		l.Cleanup = CleanupKept
		switch {
		case l.Kind == LeftoverCloneOrCache:
			l.KeptBecause = "an agent made it and AO cannot tell what still uses it"
		case l.Kind == LeftoverDaemonLog:
			l.KeptBecause = "AO never removes its daemon logs; the desktop app only moves daemon.log aside"
		case filepath.Base(l.Path) == "ao-*":
			l.KeptBecause = "small folders and files summed together, not checked one by one"
		case l.Kind == LeftoverSessionTemp && !diskguard.OwnedBy(l.Path, l.SessionID):
			l.KeptBecause = "AO did not create it for this session"
		default:
			switch why := RemovalBlock(ctx, l.Path); {
			case why != "":
				l.KeptBecause = why
			case l.Kind == LeftoverSessionTemp:
				// The row says the session ended, not that its runtime or provider
				// host stopped: a terminal spawn that failed to destroy its runtime,
				// or a chat provider that failed to stop, is still marked ended, and
				// on Unix an open file does not stop a read of the folder.
				l.KeptBecause = unconfirmedStop
			default:
				l.Cleanup = CleanupWouldRemove
			}
		}
	}
}

// unconfirmedStop is why an ended session's temp folder is always kept for now:
// AO does not record that the session's runtime or provider host stopped, so the
// report cannot tell the folder is unused. A later cleanup needs that record.
const unconfirmedStop = "AO does not record that the session's agent stopped; a runtime or provider may still use it"

// subDirs lists the real directories in path; links and junctions are skipped,
// including path itself.
func subDirs(path string) []dirEntry {
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() {
		return nil
	}
	entries, err := listDir(path)
	if err != nil {
		return nil
	}
	return slices.DeleteFunc(entries, func(e dirEntry) bool { return !e.dir || e.link })
}

func latest(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}
