package disk

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// fileID identifies a file's data on disk, so hardlinks count once.
type fileID struct {
	volume uint64
	file   uint64
}

// dirEntry is one entry of a directory listing.
type dirEntry struct {
	name string
	dir  bool
	// link marks a symlink, junction or other reparse point: never followed.
	link    bool
	size    int64
	modTime time.Time
	id      fileID
}

// rebuildableNames are the directory names that a build or install recreates.
var rebuildableNames = []string{"node_modules", "bin", "obj", ".next", "dist"}

// bucket is one outermost rebuildable-named directory.
type bucket struct {
	rel   string // slash-separated, relative to the walked root
	bytes int64
}

type treeUsage struct {
	bytes      int64
	unreadable int
	buckets    []bucket
	// newest is the latest change outside the rebuildable directories.
	newest time.Time
	// localFiles are relative paths of settings-like files, inside the
	// rebuildable directories too: only git can say whether those are rebuildable.
	localFiles []string
	// repos are the relative paths of the directories below the root that hold a
	// repository of their own.
	repos []string
}

// walker measures trees. One walker serves a whole report, so a file shared by
// hardlinks is counted where it is first seen.
type walker struct {
	seen map[fileID]struct{}
}

func newWalker() *walker { return &walker{seen: map[fileID]struct{}{}} }

type walkOptions struct {
	// worktree collects rebuildable directories and settings files, and checks
	// that the other files can be opened for reading.
	worktree bool
}

// maxLocalFiles bounds the settings files a row lists. It is applied after git
// says which are ignored: a cap before that could drop the one that matters.
const maxLocalFiles = 50

// walk measures root without following links. Anything it cannot read is
// counted in unreadable; only cancellation is an error.
func (w *walker) walk(ctx context.Context, root string, opts walkOptions) (treeUsage, error) {
	var usage treeUsage
	info, err := os.Lstat(root)
	switch {
	case os.IsNotExist(err):
		return usage, nil
	case err != nil:
		usage.unreadable++
		return usage, nil //nolint:nilerr // unreadable is a result, not a failure
	case info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0:
		// A worktree reached through a link is one nothing was looked at in.
		if opts.worktree {
			usage.unreadable++
		}
		return usage, nil
	case !info.IsDir():
		usage.bytes, usage.newest = info.Size(), info.ModTime()
		return usage, nil
	}

	type frame struct {
		path, rel string
		bucket    int // index into usage.buckets, or -1
	}
	stack := []frame{{path: root, bucket: -1}}
	for len(stack) > 0 {
		if err := ctx.Err(); err != nil {
			return usage, err
		}
		current := stack[len(stack)-1]
		stack = stack[:len(stack)-1]

		entries, err := listDir(current.path)
		if err != nil {
			usage.unreadable++
			// Keep what was listed before the failure.
		}
		for _, entry := range entries {
			rel := entry.name
			if current.rel != "" {
				rel = current.rel + "/" + entry.name
			}
			if opts.worktree {
				if current.rel != "" && strings.EqualFold(entry.name, ".git") {
					usage.repos = append(usage.repos, current.rel)
				}
				// Before anything is skipped: a link is a file too.
				if !entry.dir && isLocalFile(entry.name) {
					usage.localFiles = append(usage.localFiles, rel)
				}
			}
			if entry.link {
				continue
			}
			full := filepath.Join(current.path, entry.name)
			if entry.dir {
				next := frame{path: full, rel: rel, bucket: current.bucket}
				if opts.worktree && next.bucket < 0 && slices.Contains(rebuildableNames, entry.name) {
					usage.buckets = append(usage.buckets, bucket{rel: rel})
					next.bucket = len(usage.buckets) - 1
				}
				stack = append(stack, next)
				continue
			}
			size := entry.size
			if entry.id != (fileID{}) && size > 0 {
				if _, counted := w.seen[entry.id]; counted {
					size = 0
				} else {
					w.seen[entry.id] = struct{}{}
				}
			}
			usage.bytes += size
			if current.bucket >= 0 {
				usage.buckets[current.bucket].bytes += size
				continue
			}
			if entry.modTime.After(usage.newest) {
				usage.newest = entry.modTime
			}
			if !opts.worktree {
				continue
			}
			// A locked or forbidden file here would be lost or block a removal,
			// so say it is unknown. Files in build-named directories are opened
			// later, only where git does not confirm the directory rebuildable
			// (unreadableFiles): that is large, and pointless for rebuildable output.
			if probeFile(full) != nil {
				usage.unreadable++
			}
		}
	}
	return usage, nil
}

// unreadableFiles counts the entries below dir that cannot be listed or opened
// for reading. Links are not followed.
func (w *walker) unreadableFiles(ctx context.Context, dir string) (int, error) {
	unreadable := 0
	stack := []string{dir}
	for len(stack) > 0 {
		if err := ctx.Err(); err != nil {
			return unreadable, err
		}
		current := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		entries, err := listDir(current)
		if err != nil {
			unreadable++
		}
		for _, entry := range entries {
			full := filepath.Join(current, entry.name)
			switch {
			case entry.link:
			case entry.dir:
				stack = append(stack, full)
			case probeFile(full) != nil:
				unreadable++
			}
		}
	}
	return unreadable, nil
}

// isLocalFile matches settings and data a checkout cannot give back.
func isLocalFile(name string) bool {
	name = strings.ToLower(name)
	// Every .env*: .env.local, .envrc, .env-production.
	if strings.HasPrefix(name, ".env") {
		return !strings.HasSuffix(name, ".example") && !strings.HasSuffix(name, ".sample") && !strings.HasSuffix(name, ".template")
	}
	for _, suffix := range []string{".local.json", ".db", ".sqlite", ".sqlite3"} {
		if strings.HasSuffix(name, suffix) {
			return true
		}
	}
	return false
}
