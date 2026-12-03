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

func (s *Service) goCacheDir() string {
	return filepath.Join(filepath.Dir(s.deps.DataDir), "tools", "gocache")
}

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

// trimmableCache scans the cache and returns its limit, or why it is kept whole.
func (s *Service) trimmableCache(ctx context.Context) (goCacheContents, int64, string) {
	dir := s.goCacheDir()
	none := goCacheContents{}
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
	dir := s.goCacheDir()
	if _, err := os.Lstat(dir); errors.Is(err, fs.ErrNotExist) {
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
	for _, file := range contents.files {
		if contents.bytes-item.Bytes <= limit {
			break
		}
		item.files = append(item.files, file)
		item.Bytes += file.size
		item.Count++
	}
	if item.Count == 0 {
		plan.Kept = append(plan.Kept, CleanKept{Kind: CleanGoCache, Path: dir, Bytes: contents.bytes, Reason: "no entry in it may be removed"})
		return
	}
	item.Reason = fmt.Sprintf("Go build cache is %s, over the %s limit: its oldest entries, only while no Go build runs",
		gigabytes(contents.bytes), gigabytes(limit))
	if running, err := s.goRunning(ctx); err == nil && running != "" {
		item.Reason += " (one is running now: " + running + ")"
	}
	plan.Items = append(plan.Items, item)
}

// applyGoCache removes the plan's cache entries that are still unused since the
// plan, oldest first, until the cache is within its limit.
func (s *Service) applyGoCache(ctx context.Context, log *cleanLog, item CleanItem, outcome *CleanOutcome) error {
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
		shards                      = map[string]bool{}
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
		if now.size != planned.size || !now.modTime.Equal(planned.modTime) {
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
			clear(shards)
		}
		shard := filepath.Dir(planned.path)
		plain, known := shards[shard]
		if !known {
			plain = isPlainDir(shard)
			shards[shard] = plain
		}
		if !plain {
			changed++
			continue
		}
		info, err := os.Lstat(planned.path)
		if errors.Is(err, fs.ErrNotExist) {
			total -= now.size
			gone++
			continue
		}
		if err != nil || !info.Mode().IsRegular() || info.Size() != planned.size || !info.ModTime().Equal(planned.modTime) {
			changed++
			continue
		}
		const reason = "Go build cache over its limit"
		if err := log.removing(planned.path, planned.size, reason); err != nil {
			outcome.Skipped = err.Error()
			return err
		}
		if err := os.Remove(planned.path); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				total -= now.size
				gone++
			} else {
				failed++
				firstFailure = cmp.Or(firstFailure, err)
			}
			if err := log.append(logNotRemoved, planned.path, planned.size, err.Error()); err != nil {
				outcome.Skipped = err.Error()
				return err
			}
			continue
		}
		total -= planned.size
		outcome.Removed = true
		outcome.Bytes += planned.size
		outcome.Count++
		if err := log.append(logRemoved, planned.path, planned.size, reason); err != nil {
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
