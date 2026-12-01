package disk

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"time"
)

// aoTempName matches the leftovers in the temp folder that are clearly AO's:
// ao-…, ao7-main, ao18-gocache.
var aoTempName = regexp.MustCompile(`(?i)^ao\d*[-_]`)

// smallTempBytes is the size under which temp leftovers are summed up.
const smallTempBytes = 20 << 20

type location struct{ key, path string }

// cacheLocations are the shared package and build caches builds fill.
func (s *Service) cacheLocations() []location {
	home, env := s.deps.HomeDir, s.deps.Getenv
	aoHome := filepath.Dir(s.deps.DataDir)
	var found []location
	add := func(key string, parts ...string) {
		if parts[0] != "" {
			found = append(found, location{key: key, path: filepath.Join(parts...)})
		}
	}
	local := env("LOCALAPPDATA")
	userCache := local
	switch runtime.GOOS {
	case "darwin":
		userCache = filepath.Join(home, "Library", "Caches")
	case "windows":
	default:
		userCache = env("XDG_CACHE_HOME")
		if userCache == "" {
			userCache = filepath.Join(home, ".cache")
		}
	}

	add("go_build", env("GOCACHE"))
	add("go_build", userCache, "go-build")
	add("go_build", aoHome, "tools", "gocache")
	add("go_modules", env("GOMODCACHE"))
	if gopath := env("GOPATH"); gopath != "" {
		add("go_modules", filepath.SplitList(gopath)[0], "pkg", "mod")
	}
	add("go_modules", home, "go", "pkg", "mod")
	add("go_modules", aoHome, "tools", "gopath", "pkg", "mod")

	add("npm", env("npm_config_cache"))
	add("npm", home, ".npm")
	add("npm", local, "npm-cache")

	add("pnpm", local, "pnpm", "store")
	add("pnpm", local, "pnpm-store")
	add("pnpm", home, ".local", "share", "pnpm", "store")
	add("pnpm", home, "Library", "pnpm", "store")
	add("pnpm", home, ".pnpm-store")

	add("nuget", env("NUGET_PACKAGES"))
	add("nuget", home, ".nuget", "packages")
	add("nuget", local, "NuGet")
	return found
}

func (s *Service) measureItem(ctx context.Context, walk *walker, key, path string) (Item, bool, error) {
	item, _, found, err := s.measurePath(ctx, walk, key, path)
	return item, found, err
}

// measurePath is measureItem with the latest change in the tree.
func (s *Service) measurePath(ctx context.Context, walk *walker, key, path string) (Item, time.Time, bool, error) {
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return Item{}, time.Time{}, false, nil
	}
	var changed time.Time
	if err == nil {
		changed = info.ModTime()
	}
	usage, err := walk.walk(ctx, path, walkOptions{})
	if err != nil {
		return Item{}, time.Time{}, false, err
	}
	item := Item{Key: key, Path: path, Bytes: usage.bytes, SizeUnknown: usage.unreadable > 0}
	return item, latest(changed, usage.newest), true, nil
}

// measureOutside measures what is not a worktree: caches, temp leftovers and
// AO's own growing files.
func (s *Service) measureOutside(ctx context.Context, walk *walker, report *Report, worktrees []*candidate) error {
	seen := map[string]bool{}
	for _, c := range worktrees {
		seen[pathKey(c.path)] = true
	}
	appendItem := func(list *[]Item, key, path string) error {
		if seen[pathKey(path)] {
			return nil
		}
		seen[pathKey(path)] = true
		item, found, err := s.measureItem(ctx, walk, key, path)
		if found {
			*list = append(*list, item)
		}
		return err
	}

	for _, cache := range s.cacheLocations() {
		s.step("cache: " + cache.path)
		if err := appendItem(&report.Caches, cache.key, cache.path); err != nil {
			return err
		}
	}

	s.step("temporary files")
	if err := s.measureTemp(ctx, walk, report, seen); err != nil {
		return err
	}

	s.step("AO data")
	aoHome := filepath.Dir(s.deps.DataDir)
	for _, item := range []location{
		{"daemon_log", filepath.Join(aoHome, "daemon.log")},
		{"artifacts", filepath.Join(s.deps.DataDir, "artifacts")},
		{"discarded", filepath.Join(s.deps.DataDir, "worktrees", discardedDir)},
	} {
		if err := appendItem(&report.Data, item.key, item.path); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) measureTemp(ctx context.Context, walk *walker, report *Report, seen map[string]bool) error {
	entries, err := listDir(s.deps.TempDir)
	if err != nil {
		report.Warnings = append(report.Warnings, "the temp folder could not be listed: "+err.Error())
		return nil //nolint:nilerr // an unreadable temp folder is a warning, not a failed report
	}
	small := Item{Key: "temp_small", Path: s.deps.TempDir}
	var smallCount int
	leftovers := tempLeftovers{now: s.deps.Now()}
	for _, entry := range entries {
		path := filepath.Join(s.deps.TempDir, entry.name)
		if entry.link || !aoTempName.MatchString(entry.name) || seen[pathKey(path)] {
			continue
		}
		item, changed, found, err := s.measurePath(ctx, walk, "temp", path)
		if err != nil {
			return err
		}
		if found {
			leftovers.add(path, entry.name, item, changed)
		}
		switch {
		case !found:
		case item.Bytes >= smallTempBytes:
			report.Temp = append(report.Temp, item)
		default:
			smallCount++
			small.Bytes += item.Bytes
			small.SizeUnknown = small.SizeUnknown || item.SizeUnknown
		}
	}
	slices.SortFunc(report.Temp, func(a, b Item) int { return int(min(max(b.Bytes-a.Bytes, -1), 1)) })
	if smallCount > 0 {
		report.Temp = append(report.Temp, small)
	}
	return s.measureLeftovers(ctx, walk, report, leftovers.all(s.deps.TempDir))
}

// maxTables is how many of the database's biggest tables are reported.
const maxTables = 6

func (s *Service) measureDatabase(ctx context.Context, report *Report, warn func(string, ...any)) error {
	path := filepath.Join(s.deps.DataDir, "ao.db")
	database := &Database{Path: path, Tables: []Table{}}
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if info, err := os.Stat(path + suffix); err == nil {
			database.Bytes += info.Size()
		}
	}
	if database.Bytes == 0 {
		return nil
	}
	report.Database = database
	usage, err := s.deps.Store.StorageUsage(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		database.Unknown = true
		warn("the database tables could not be read: %v", err)
		return nil
	}
	database.FreeBytes = usage.FreeBytes
	for _, table := range usage.Tables[:min(len(usage.Tables), maxTables)] {
		database.Tables = append(database.Tables, Table{Name: table.Name, Rows: table.Rows, ApproxBytes: table.ApproxBytes})
	}
	return nil
}
