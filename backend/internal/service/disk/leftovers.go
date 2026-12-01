package disk

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"time"
)

// Old leftovers are only ever listed. Nothing here removes anything.

// daemonLogListBytes is the size from which daemon.log is listed.
const daemonLogListBytes = 50 << 20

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
)

// Leftover is a temp folder that looks safe to clear by hand, and why.
type Leftover struct {
	Kind        LeftoverKind `json:"kind"`
	Path        string       `json:"path"`
	Bytes       int64        `json:"bytes"`
	SizeUnknown bool         `json:"sizeUnknown"`
	LastChanged *time.Time   `json:"lastChanged,omitempty"`
	SessionID   string       `json:"sessionId,omitempty"`
	Reason      string       `json:"reason"`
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

	// Nothing rotates daemon.log, so it only grows. It is listed once it is
	// large, with its size; only the user removes or trims it.
	logPath := filepath.Join(filepath.Dir(s.deps.DataDir), "daemon.log")
	if info, err := os.Lstat(logPath); err == nil && info.Mode().IsRegular() && info.Size() >= daemonLogListBytes {
		changed := info.ModTime()
		found = append(found, Leftover{
			Kind: LeftoverDaemonLog, Path: logPath, Bytes: info.Size(), LastChanged: &changed,
			Reason: "daemon.log is never rotated and only grows; AO does not remove it. Stop AO and remove it yourself if you do not need the old lines",
		})
	}

	slices.SortStableFunc(found, func(a, b Leftover) int { return int(min(max(b.Bytes-a.Bytes, -1), 1)) })
	report.Leftovers = append(report.Leftovers, found...)
	return nil
}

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
