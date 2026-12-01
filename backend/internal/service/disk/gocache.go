package disk

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
)

// goCacheReadme is what Go writes at the top of a build cache it made.
const goCacheReadme = "This directory holds cached build artifacts from the Go build system."

var (
	// goCacheShard is a folder `go clean -cache` removes whole: Go keeps its
	// entries in 256 folders named 00 to ff.
	goCacheShard = regexp.MustCompile(`^[0-9a-f]{2}$`)
	// goCacheEntry is what Go names a file in a shard: the hex SHA-256 of the
	// entry, then -a (an action) or -d (its data).
	goCacheEntry = regexp.MustCompile(`^[0-9a-f]{64}-[ad]$`)
)

// GoCacheBlock says why `go clean -cache` could not be trusted to touch only Go's
// own files in dir, "" when it could. It is a plain folder that Go made (its
// README is there), and every entry the command would delete is looked at by
// name, nothing is read or followed: each two-hex shard must be a real folder
// holding only files named the way Go names them, and log.txt, which the command
// also removes, must be a plain file if it is there. A subfolder, link or
// junction, any other name, or anything that cannot be listed counts against the
// whole cache: a checkout or .env someone put in there is not Go's.
func GoCacheBlock(dir string) string {
	info, err := os.Lstat(dir)
	switch {
	case err != nil:
		return "it could not be read: " + err.Error()
	case !info.IsDir():
		return "it is a link, junction or file, not a folder"
	}
	if !goCacheMadeByGo(filepath.Join(dir, "README")) {
		return "it has no Go build cache README (a plain file), so Go did not make it"
	}
	// The exact paths Go opens, so a name that only matches by letter case on a
	// case-insensitive volume (LOG.TXT, AB) is looked at too.
	switch info, err := os.Lstat(filepath.Join(dir, "log.txt")); {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return "log.txt could not be read: " + err.Error()
	case !info.Mode().IsRegular():
		return "log.txt is a folder, link or junction, not a plain file"
	}
	for i := 0; i < 256; i++ {
		shard := filepath.Join(dir, fmt.Sprintf("%02x", i))
		info, err := os.Lstat(shard)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return "the shard " + shard + " could not be read: " + err.Error()
		}
		if !info.IsDir() {
			return "the shard " + shard + " is a link, junction or file, not a folder"
		}
		files, err := os.ReadDir(shard)
		if err != nil {
			return "the shard " + shard + " could not be listed: " + err.Error()
		}
		for _, file := range files {
			if !file.Type().IsRegular() || !goCacheEntry.MatchString(file.Name()) {
				return "the shard " + shard + " holds " + file.Name() + ", which Go did not name or is not a plain file"
			}
		}
	}
	return ""
}

// goCacheMadeByGo reports whether path is a plain file that starts with the
// README Go writes. It is checked with Lstat first, so a FIFO or link is never
// opened, and only as many bytes as the signature are read.
func goCacheMadeByGo(path string) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	head := make([]byte, len(goCacheReadme))
	n, _ := io.ReadFull(f, head)
	return string(head[:n]) == goCacheReadme
}

func gigabytes(n int64) string { return fmt.Sprintf("%.1f GB", float64(n)/(1<<30)) }

// goCacheLeftover is the shared Go build cache AO's daily scripts hand to every
// session, set against the user's limit. It is measured already (caches); this
// only says what a cleanup would do with it.
func (s *Service) goCacheLeftover(ctx context.Context, report *Report) (Leftover, bool) {
	dir := filepath.Join(filepath.Dir(s.deps.DataDir), "tools", "gocache")
	var cache *Item
	for i := range report.Caches {
		if pathKey(report.Caches[i].Path) == pathKey(dir) {
			cache = &report.Caches[i]
		}
	}
	if cache == nil {
		return Leftover{}, false
	}
	limitGB := 0
	if s.deps.GoCacheLimitGB != nil {
		if limit, err := s.deps.GoCacheLimitGB(ctx); err == nil {
			limitGB = limit
		}
	}
	limit := int64(limitGB) << 30
	leftover := Leftover{Kind: LeftoverGoCache, Path: dir, Bytes: cache.Bytes, SizeUnknown: cache.SizeUnknown, Cleanup: CleanupKept}
	switch {
	case limitGB <= 0:
		leftover.Reason = "shared Go build cache; no size limit is set"
		leftover.KeptBecause = "no limit is set"
	case cache.SizeUnknown:
		leftover.Reason = fmt.Sprintf("shared Go build cache against the %d GB limit; some of it could not be measured", limitGB)
		leftover.KeptBecause = "its size could not be measured in full"
	case cache.Bytes <= limit:
		leftover.Reason = fmt.Sprintf("shared Go build cache, %s of the %d GB limit", gigabytes(cache.Bytes), limitGB)
		leftover.KeptBecause = "it is under the limit"
	default:
		leftover.Reason = fmt.Sprintf("shared Go build cache, over the %d GB limit", limitGB)
		if why := GoCacheBlock(dir); why != "" {
			leftover.KeptBecause = why
		} else {
			leftover.Cleanup = CleanupWouldRemove
		}
	}
	return leftover, true
}
