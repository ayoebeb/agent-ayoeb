package disk

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

// goCacheReadme is what Go writes at the top of a build cache it made.
const goCacheReadme = "This directory holds cached build artifacts from the Go build system."

// goCacheEntry is what Go names an entry in a shard (one of the 256 folders 00
// to ff that `go clean -cache` removes whole): the hex SHA-256 of the entry, then
// -a (an action) or -d (its data). The shard is the first two digits of it.
var goCacheEntry = regexp.MustCompile(`^[0-9a-f]{64}-[ad]$`)

// goCacheFile is one entry of the cache that is a plain file at the exact path Go
// uses for it: the only kind a trim ever removes.
type goCacheFile struct {
	path    string
	size    int64
	modTime time.Time
}

// goCacheContents is what a scan of a trusted build cache found.
type goCacheContents struct {
	files []goCacheFile
	// bytes counts every file of the cache, the ones a trim leaves too.
	bytes int64
	// shards identify, by name, the very folders that were listed, so a trim can
	// tell whether a shard's name still leads to the one that was looked at.
	shards map[string]os.FileInfo
}

// GoCacheBlock says why the cache in dir could not be trusted to hold only Go's
// own files, "" when it does. See scanGoCache.
func GoCacheBlock(dir string) string {
	_, why := scanGoCache(dir)
	return why
}

// scanGoCache lists the cache's entries, or says why it is not trusted. It is a
// plain folder that Go made (its README is there), and every entry `go clean
// -cache` would delete is looked at by name, nothing is read or followed: each
// two-hex shard must be a real folder holding only entries named the way Go names
// them, and log.txt, which the command also removes, must be a plain file if it
// is there. An entry is a plain file, or, for -d, the folder Go 1.24 and later
// keep a `go run` or `go tool` executable in, holding plain files only. Any other
// folder, link or junction, any other name, or anything that cannot be listed
// counts against the whole cache: a checkout or .env someone put in there is not
// Go's.
func scanGoCache(dir string) (goCacheContents, string) {
	found := goCacheContents{shards: map[string]os.FileInfo{}}
	refuse := func(why string) (goCacheContents, string) { return goCacheContents{}, why }
	info, err := os.Lstat(dir)
	switch {
	case err != nil:
		return refuse("it could not be read: " + err.Error())
	case !info.IsDir():
		return refuse("it is a link, junction or file, not a folder")
	}
	if !goCacheMadeByGo(filepath.Join(dir, "README")) {
		return refuse("it has no Go build cache README (a plain file), so Go did not make it")
	}
	// The exact paths Go opens, so a name that only matches by letter case on a
	// case-insensitive volume (LOG.TXT, AB) is looked at too.
	switch info, err := os.Lstat(filepath.Join(dir, "log.txt")); {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return refuse("log.txt could not be read: " + err.Error())
	case !info.Mode().IsRegular():
		return refuse("log.txt is a folder, link or junction, not a plain file")
	default:
		found.bytes += info.Size()
	}
	for _, name := range []string{"README", "trim.txt"} {
		if info, err := os.Lstat(filepath.Join(dir, name)); err == nil && info.Mode().IsRegular() {
			found.bytes += info.Size()
		}
	}
	for i := 0; i < 256; i++ {
		prefix := fmt.Sprintf("%02x", i)
		shard := filepath.Join(dir, prefix)
		info, err := os.Lstat(shard)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return refuse("the shard " + shard + " could not be read: " + err.Error())
		}
		if !info.IsDir() {
			return refuse("the shard " + shard + " is a link, junction or file, not a folder")
		}
		folder, entries, err := listShard(shard)
		if err != nil {
			return refuse("the shard " + shard + " could not be listed: " + err.Error())
		}
		found.shards[prefix] = folder
		for _, entry := range entries {
			name := entry.Name()
			if !goCacheEntry.MatchString(name) || !strings.HasPrefix(name, prefix) {
				return refuse("the shard " + shard + " holds " + name + ", which Go did not name")
			}
			switch {
			case entry.Type().IsRegular():
				// Asked of the file itself: a Windows listing can carry an old
				// time, and an apply compares it with this one.
				info, err := os.Lstat(filepath.Join(shard, name))
				if errors.Is(err, os.ErrNotExist) {
					continue
				}
				if err != nil || !info.Mode().IsRegular() {
					return refuse("the entry " + name + " could not be read as a plain file")
				}
				found.bytes += info.Size()
				found.files = append(found.files, goCacheFile{path: filepath.Join(shard, name), size: info.Size(), modTime: info.ModTime()})
			case entry.IsDir() && strings.HasSuffix(name, "-d"):
				size, why := goExecutable(filepath.Join(shard, name))
				if why != "" {
					return refuse(why)
				}
				found.bytes += size
			default:
				return refuse("the shard " + shard + " holds " + name + ", which is a folder, link or junction, not a plain file")
			}
		}
	}
	return found, ""
}

// listShard lists a shard and identifies the folder that was listed. Both come
// from one open handle: an identity read from the path later could be that of
// whatever stands there by then.
func listShard(dir string) (os.FileInfo, []os.DirEntry, error) {
	f, err := os.Open(dir)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = f.Close() }()
	folder, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	// The open follows a link, so what was opened must be the real folder here.
	there, err := os.Lstat(dir)
	if err != nil {
		return nil, nil, err
	}
	if !there.IsDir() || !os.SameFile(there, folder) {
		return nil, nil, errors.New("it changed while it was read")
	}
	entries, err := f.ReadDir(-1)
	if err != nil {
		return nil, nil, err
	}
	slices.SortFunc(entries, func(a, b os.DirEntry) int { return strings.Compare(a.Name(), b.Name()) })
	return folder, entries, nil
}

// goExecutable sizes the folder Go keeps a cached executable in, which may hold
// plain files only.
func goExecutable(dir string) (int64, string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0, "the executable folder " + dir + " could not be listed: " + err.Error()
	}
	var size int64
	for _, entry := range entries {
		if !entry.Type().IsRegular() || isLocalFile(entry.Name()) || strings.EqualFold(entry.Name(), ".git") {
			return 0, "the executable folder " + dir + " holds " + entry.Name() + ", which Go did not put there"
		}
		info, err := entry.Info()
		if err != nil {
			return 0, "the executable folder " + dir + " could not be read: " + err.Error()
		}
		size += info.Size()
	}
	return size, ""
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
	dir := s.deps.GoCacheDir
	if dir == "" {
		return Leftover{}, false
	}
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
