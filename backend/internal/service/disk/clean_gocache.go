package disk

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// goBuildTools are the processes that read or write the build cache while they
// run. gopls is left out: it stays up for as long as an editor does, and it
// takes a missing entry as a cache miss.
var goBuildTools = map[string]bool{"go": true, "compile": true, "link": true, "asm": true, "vet": true, "cgo": true}

// goCheckEvery is how often a running trim looks for Go again.
const goCheckEvery = 2 * time.Second

// goCacheRecent is how long an entry stays after its last time. Go renews an
// entry's time only when it is over an hour old, so a newer one may be in use or
// just have been. A build that loses an entry anyway fails once and rebuilds it.
const goCacheRecent = 2 * time.Hour

// periodicCheckNote is what the user is told before applying: nothing holds off
// a build that starts between two looks at the processes.
const periodicCheckNote = "AO checks for a running Go build every 2 seconds, not continuously: " +
	"a build that starts during the trim can fail once and then rebuild"

// noManagedCache is why nothing is trimmed when no cache is configured.
const noManagedCache = "AO has no Go build cache of its own configured (AO_GOCACHE), so there is nothing it may trim"

// goRunning names a running Go build process, "" when there is none. A process
// list that cannot be read is an error, which keeps the cache.
func (s *Service) goRunning(ctx context.Context) (string, error) {
	processes, err := s.deps.listProcesses(ctx)
	if err != nil {
		return "", err
	}
	for _, p := range processes {
		name := strings.TrimSuffix(strings.ToLower(filepath.Base(p.name)), ".exe")
		if goBuildTools[name] {
			return fmt.Sprintf("%s (%d)", p.name, p.pid), nil
		}
	}
	return "", nil
}

// entryResult is what happened to one planned entry.
type entryResult int

const (
	// entryUntouched: nothing was tried (its record could not be written).
	entryUntouched entryResult = iota
	entryRemoved
	entryGone
	entryChanged
	entryFailed
)

var errShardSwapped = errors.New("its folder is not the one that was checked")

// pinShard opens the shard folder under the cache root and keeps it only if it
// is the very folder the scan listed. The entry is then looked at and removed
// through this handle, so nothing swapped in at the shard's name can redirect
// the removal: not a link out of the cache, nor one to a folder inside it that
// was never looked at.
func pinShard(root *os.Root, name string, listed os.FileInfo) (*os.Root, error) {
	there, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !there.IsDir() {
		return nil, errShardSwapped
	}
	shard, err := root.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	opened, err := shard.Stat(".")
	if err != nil || listed == nil || !os.SameFile(listed, opened) {
		_ = shard.Close()
		return nil, errShardSwapped
	}
	return shard, nil
}

// removeEntry removes one planned entry from the shard folder that was checked,
// with its record written ahead. cause says why a removal failed; err is set
// only when the log failed.
func (s *Service) removeEntry(root *os.Root, log *cleanLog, planned goCacheFile, listed os.FileInfo) (result entryResult, cause, err error) {
	name, base := filepath.Base(filepath.Dir(planned.path)), filepath.Base(planned.path)
	shard, cause := pinShard(root, name, listed)
	switch {
	case errors.Is(cause, fs.ErrNotExist):
		return entryGone, nil, nil
	case errors.Is(cause, errShardSwapped):
		return entryChanged, nil, nil
	case cause != nil:
		return entryFailed, cause, nil
	}
	defer func() { _ = shard.Close() }()

	// unchanged says the shard's name still leads to the pinned folder and the
	// entry in it is still the plain file the plan saw.
	unchanged := func() (bool, error) {
		there, err := root.Lstat(name)
		if err != nil {
			return false, err
		}
		pinned, err := shard.Stat(".")
		if err != nil || !there.IsDir() || !os.SameFile(there, pinned) {
			return false, err
		}
		info, err := shard.Lstat(base)
		if err != nil {
			return false, err
		}
		return info.Mode().IsRegular() && info.Size() == planned.size && info.ModTime().Equal(planned.modTime), nil
	}
	same, cause := unchanged()
	switch {
	case errors.Is(cause, fs.ErrNotExist):
		return entryGone, nil, nil
	case cause != nil:
		// A locked file may not even let itself be looked at.
		return entryFailed, cause, nil
	case !same:
		return entryChanged, nil, nil
	}
	const reason = "Go build cache over its limit"
	if err := log.removing(planned.path, planned.size, reason); err != nil {
		return entryUntouched, nil, err
	}
	// Asked again: the flush above takes time.
	same, cause = unchanged()
	if same {
		if s.deps.beforeUnlink != nil {
			s.deps.beforeUnlink(planned.path)
		}
		cause = shard.Remove(base)
	} else if cause == nil {
		cause = errors.New("it changed while its record was written")
	}
	if cause != nil {
		result = entryFailed
		if errors.Is(cause, fs.ErrNotExist) {
			result = entryGone
		}
		return result, cause, log.append(logNotRemoved, planned.path, planned.size, cause.Error())
	}
	return entryRemoved, nil, log.append(logRemoved, planned.path, planned.size, reason)
}

// openCacheRoot opens the cache folder for removing, only while it is the real
// folder at that path: not a link or junction, under a real folder.
func openCacheRoot(dir string) (*os.Root, string) {
	if dir == "" {
		return nil, noManagedCache
	}
	if !isPlainDir(filepath.Dir(dir)) || !isPlainDir(dir) {
		return nil, dir + " is not a real folder (a link or junction is in the way)"
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, "it could not be opened: " + err.Error()
	}
	opened, errOpened := root.Stat(".")
	there, errThere := os.Lstat(dir)
	if errOpened != nil || errThere != nil || !os.SameFile(opened, there) {
		_ = root.Close()
		return nil, dir + " changed while it was opened"
	}
	return root, ""
}

// trimmableCache scans the cache and returns its limit, or why it is kept whole.
func (s *Service) trimmableCache(ctx context.Context) (goCacheContents, int64, string) {
	dir := s.deps.GoCacheDir
	none := goCacheContents{}
	if dir == "" {
		return none, 0, noManagedCache
	}
	if s.deps.GoCacheLimitGB == nil {
		return none, 0, "no limit is set"
	}
	limitGB, err := s.deps.GoCacheLimitGB(ctx)
	if err != nil {
		return none, 0, "the limit could not be read: " + err.Error()
	}
	if limitGB <= 0 {
		return none, 0, "no limit is set"
	}
	// A linked tools folder would point the trim somewhere else.
	if !isPlainDir(filepath.Dir(dir)) {
		return none, 0, filepath.Dir(dir) + " is a link, junction or file, not a folder"
	}
	contents, why := scanGoCache(dir)
	if why != "" {
		return none, 0, why
	}
	limit := int64(limitGB) * s.deps.gigabyte
	if contents.bytes <= limit {
		return none, 0, fmt.Sprintf("it is under the limit (%s of %d GB)", gigabytes(contents.bytes), limitGB)
	}
	return contents, limit, ""
}

// isPlainDir reports whether path is a real directory: not a link or junction.
func isPlainDir(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir()
}

func (s *Service) planGoCache(ctx context.Context, plan *CleanPlan) {
	dir := s.deps.GoCacheDir
	if _, err := os.Lstat(dir); dir != "" && errors.Is(err, fs.ErrNotExist) {
		return
	}
	contents, limit, kept := s.trimmableCache(ctx)
	if kept != "" {
		plan.Kept = append(plan.Kept, CleanKept{Kind: CleanGoCache, Path: dir, Reason: kept})
		return
	}
	// Oldest use first: Go renews an entry's time when it uses it.
	slices.SortFunc(contents.files, func(a, b goCacheFile) int {
		return cmp.Or(a.modTime.Compare(b.modTime), strings.Compare(a.path, b.path))
	})
	item := CleanItem{Kind: CleanGoCache, Path: dir}
	cutoff := s.deps.Now().Add(-goCacheRecent)
	for _, file := range contents.files {
		if contents.bytes-item.Bytes <= limit || !file.modTime.Before(cutoff) {
			break
		}
		item.files = append(item.files, file)
		item.Bytes += file.size
		item.Count++
	}
	if item.Count == 0 {
		plan.Kept = append(plan.Kept, CleanKept{Kind: CleanGoCache, Path: dir, Bytes: contents.bytes,
			Reason: "it is over the limit, but every entry that could go was used in the last 2 hours"})
		return
	}
	item.Reason = fmt.Sprintf("Go build cache is %s, over the %s limit: its oldest entries",
		gigabytes(contents.bytes), gigabytes(limit))
	if contents.bytes-item.Bytes > limit {
		item.Reason += "; the rest was used in the last 2 hours and stays, so it remains over the limit"
	}
	if running, err := s.goRunning(ctx); err == nil && running != "" {
		item.Reason += " (a Go build is running now, so applying would remove nothing: " + running + ")"
	}
	item.Reason += ". " + periodicCheckNote
	plan.Items = append(plan.Items, item)
}

// applyGoCache removes the plan's cache entries that are still unused since the
// plan, oldest first, until the cache is within its limit.
func (s *Service) applyGoCache(ctx context.Context, log *cleanLog, item CleanItem, outcome *CleanOutcome) error {
	// Every removal goes through this handle on the cache folder, which cannot
	// reach outside it whatever is swapped in below.
	root, why := openCacheRoot(s.deps.GoCacheDir)
	if why != "" {
		outcome.Skipped = why
		return nil
	}
	defer func() { _ = root.Close() }()
	contents, limit, kept := s.trimmableCache(ctx)
	if kept != "" {
		outcome.Skipped = kept
		return nil
	}
	// total counts this scan's files and nothing else, so only a file of this
	// scan may be taken off it: one Go evicted before was never in it.
	total := contents.bytes
	fresh := make(map[string]goCacheFile, len(contents.files))
	for _, file := range contents.files {
		fresh[file.path] = file
	}
	var (
		seen, gone, changed, failed int
		stopped                     string
		checked                     time.Time
		firstFailure                error
	)
	for _, planned := range item.files {
		if total <= limit {
			break
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		seen++
		now, found := fresh[planned.path]
		if !found {
			gone++
			continue
		}
		if now.size != planned.size || !now.modTime.Equal(planned.modTime) ||
			!now.modTime.Before(s.deps.Now().Add(-goCacheRecent)) {
			changed++
			continue
		}
		if time.Since(checked) >= goCheckEvery {
			running, err := s.goRunning(ctx)
			if err != nil {
				stopped = "running processes could not be listed: " + err.Error()
				break
			}
			if running != "" {
				stopped = "Go is running: " + running
				break
			}
			checked = time.Now()
		}
		result, cause, err := s.removeEntry(root, log, planned, contents.shards[filepath.Base(filepath.Dir(planned.path))])
		switch result {
		case entryRemoved:
			total -= planned.size
			outcome.Removed = true
			outcome.Bytes += planned.size
			outcome.Count++
		case entryGone:
			total -= now.size
			gone++
		case entryChanged:
			changed++
		case entryFailed:
			failed++
			firstFailure = cmp.Or(firstFailure, cause)
		case entryUntouched:
		}
		// Only the log fails this way, and without it nothing more is removed.
		if err != nil {
			outcome.Skipped = err.Error()
			return err
		}
	}
	var left []string
	if stopped != "" {
		left = append(left, stopped)
	}
	if gone > 0 {
		left = append(left, fmt.Sprintf("%d files were already gone", gone))
	}
	if changed > 0 {
		left = append(left, fmt.Sprintf("%d files were used or changed since the plan", changed))
	}
	if failed > 0 {
		left = append(left, fmt.Sprintf("%d files could not be removed (%v)", failed, firstFailure))
	}
	if total <= limit && seen < len(item.files) {
		left = append(left, "the rest was not needed to get within the limit")
	}
	if total > limit && stopped == "" {
		left = append(left, fmt.Sprintf("the cache is still %s over its limit; make a new plan", gigabytes(total-limit)))
	}
	outcome.Skipped = strings.Join(left, "; ")
	return nil
}
