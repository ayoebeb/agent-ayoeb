// Package diskguard keeps AO from filling the disk: a limit on the shared Go
// build cache, a temp folder per worker session, and a minimum of free space
// before a new worktree is created.
package diskguard

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

const (
	gib = int64(1) << 30

	// sizeCheckEvery is how often the cache is measured. Walking a large cache
	// costs real I/O, so the verdict is kept on disk across restarts.
	sizeCheckEvery = 24 * time.Hour
	// goCacheTick is how often the daemon looks again at a cache that is over
	// the limit but could not be cleaned because Go was running.
	goCacheTick  = time.Hour
	cleanTimeout = 10 * time.Minute
)

// goToolProcesses are the processes that read or write the build cache while
// they run. gopls is left out: it stays up for as long as an editor does, and
// it recovers from a cleared cache.
var goToolProcesses = map[string]bool{"go": true, "compile": true, "link": true, "asm": true, "vet": true, "cgo": true}

// GoCacheDir is the build cache the daily AO scripts hand to every session
// (scripts/daily-ao/daily-ao-common.ps1): tools/gocache next to the data dir.
// Only that directory is ever measured or cleared, so a daemon on another data
// dir (a test, a lab) cannot reach it.
func GoCacheDir(dataDir string) string {
	return filepath.Join(filepath.Dir(filepath.Clean(dataDir)), "tools", "gocache")
}

// GoCacheSettings is the user's choice for the cache limit.
type GoCacheSettings struct {
	// LimitGB is the size above which the cache is due for clearing. 0 is off.
	LimitGB int
	// AutoClean runs `go clean -cache`. Off is a dry run that only logs.
	AutoClean bool
}

// GoCacheLimiter clears the build cache once it outgrows the limit.
type GoCacheLimiter struct {
	CacheDir string
	// StatePath remembers the last measurement between daemon runs.
	StatePath string
	Settings  func(context.Context) (GoCacheSettings, error)
	Logger    *slog.Logger

	// The rest are seams for tests; nil takes the real thing.
	Now       func() time.Time
	Size      func(dir string, stopAbove int64) (int64, error)
	Processes func(context.Context) ([]string, error)
	Clean     func(ctx context.Context, dir string) error
}

type goCacheState struct {
	CheckedAt time.Time `json:"checkedAt"`
	LimitGB   int       `json:"limitGb"`
	Over      bool      `json:"over"`
	// Reported keeps the dry run from repeating its line every tick.
	Reported bool `json:"reported"`
}

// Run checks now and then on every tick until ctx ends.
func (l *GoCacheLimiter) Run(ctx context.Context) {
	ticker := time.NewTicker(goCacheTick)
	defer ticker.Stop()
	for {
		if err := l.Check(ctx); err != nil && ctx.Err() == nil {
			l.logger().Warn("go build cache limit: check failed", "dir", l.CacheDir, "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Check measures the cache when a day has passed and clears it when it is over
// the limit, the setting allows it and no Go process is running.
func (l *GoCacheLimiter) Check(ctx context.Context) error {
	settings, err := l.Settings(ctx)
	if err != nil {
		return fmt.Errorf("settings: %w", err)
	}
	if settings.LimitGB <= 0 {
		return nil
	}
	info, err := os.Lstat(l.CacheDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() {
		// A junction or symlink: never follow it into somebody else's files.
		return fmt.Errorf("%s is not a plain directory; leaving it alone", l.CacheDir)
	}

	now := time.Now()
	if l.Now != nil {
		now = l.Now()
	}
	limit := int64(settings.LimitGB) * gib
	state := l.readState()
	if state.LimitGB != settings.LimitGB || now.Sub(state.CheckedAt) >= sizeCheckEvery || now.Before(state.CheckedAt) {
		measure := l.Size
		if measure == nil {
			measure = dirSizeUpTo
		}
		size, err := measure(l.CacheDir, limit)
		if err != nil {
			return fmt.Errorf("measure: %w", err)
		}
		state = goCacheState{CheckedAt: now, LimitGB: settings.LimitGB, Over: size > limit}
		l.writeState(state)
	}
	if !state.Over {
		return nil
	}
	if !settings.AutoClean {
		if !state.Reported {
			l.logger().Info("go build cache limit: dry run, would run go clean -cache",
				"dir", l.CacheDir, "limitGB", settings.LimitGB)
			state.Reported = true
			l.writeState(state)
		}
		return nil
	}
	removed, err := l.removeCache(ctx)
	if err != nil || !removed {
		return err
	}
	state.Over = false
	l.writeState(state)
	return nil
}

// removeCache asks everything again right before `go clean -cache`: the setting,
// the folder, the size and the running processes. Any answer but a clear yes,
// including a check that failed, keeps the cache. It reports whether the cache
// was removed.
func (l *GoCacheLimiter) removeCache(ctx context.Context) (bool, error) {
	settings, err := l.Settings(ctx)
	if err != nil {
		return false, fmt.Errorf("settings: %w", err)
	}
	if settings.LimitGB <= 0 || !settings.AutoClean {
		return false, nil
	}
	if why := cacheBlock(l.CacheDir); why != "" {
		l.logger().Warn("go build cache limit: cache kept", "dir", l.CacheDir, "reason", why)
		return false, nil
	}
	measure := l.Size
	if measure == nil {
		measure = dirSizeUpTo
	}
	limit := int64(settings.LimitGB) * gib
	size, err := measure(l.CacheDir, limit)
	if err != nil {
		return false, fmt.Errorf("measure: %w", err)
	}
	if size <= limit {
		return false, nil
	}
	running, err := l.goRunning(ctx)
	if err != nil {
		return false, fmt.Errorf("list processes: %w", err)
	}
	if running != "" {
		l.logger().Info("go build cache limit: over the limit, waiting for go to finish",
			"dir", l.CacheDir, "process", running)
		return false, nil
	}
	clean := l.Clean
	if clean == nil {
		clean = goCleanCache
	}
	l.logger().Info("go build cache limit: removing the build cache (go clean -cache)",
		"dir", l.CacheDir, "limitGB", settings.LimitGB)
	if err := clean(ctx, l.CacheDir); err != nil {
		return false, fmt.Errorf("go clean -cache: %w", err)
	}
	l.logger().Info("go build cache limit: build cache removed", "dir", l.CacheDir)
	return true, nil
}

// goCacheReadme is what Go writes at the top of a build cache it made. A folder
// without it is not one Go made, whatever it is called.
const goCacheReadme = "This directory holds cached build artifacts from the Go build system."

var (
	// cacheShard is a folder `go clean -cache` removes whole: Go keeps its entries
	// in 256 folders named 00 to ff.
	cacheShard = regexp.MustCompile(`^[0-9a-f]{2}$`)
	// cacheEntry is what Go names a file in a shard: the hex SHA-256 of the entry,
	// then -a (an action) or -d (its data).
	cacheEntry = regexp.MustCompile(`^[0-9a-f]{64}-[ad]$`)
)

// cacheBlock says why dir must not be cleared, "" when it may. It is a plain
// folder that Go made (its README is there), and every entry `go clean -cache`
// would delete is looked at by name, nothing is read or followed: each two-hex
// shard must be a real folder holding only files named the way Go names them, no
// subfolder, link or junction. Anything else, or anything that cannot be listed,
// keeps the whole cache: a checkout or .env someone put in there is not Go's.
func cacheBlock(dir string) string {
	info, err := os.Lstat(dir)
	switch {
	case err != nil:
		return "it could not be read: " + err.Error()
	case !info.IsDir():
		return "it is a link, junction or file, not a folder"
	}
	readme, err := os.ReadFile(filepath.Join(dir, "README"))
	if err != nil || !strings.HasPrefix(string(readme), goCacheReadme) {
		return "it has no Go build cache README, so Go did not make it"
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "it could not be listed: " + err.Error()
	}
	for _, entry := range entries {
		if !cacheShard.MatchString(entry.Name()) {
			continue // not removed by go clean -cache
		}
		shard := filepath.Join(dir, entry.Name())
		if !entry.Type().IsDir() {
			return "the shard " + shard + " is a link, junction or file, not a folder"
		}
		files, err := os.ReadDir(shard)
		if err != nil {
			return "the shard " + shard + " could not be listed: " + err.Error()
		}
		for _, file := range files {
			if !file.Type().IsRegular() || !cacheEntry.MatchString(file.Name()) {
				return "the shard " + shard + " holds " + file.Name() + ", which Go did not name or is not a plain file"
			}
		}
	}
	return ""
}

func (l *GoCacheLimiter) goRunning(ctx context.Context) (string, error) {
	list := l.Processes
	if list == nil {
		list = processCommands
	}
	commands, err := list(ctx)
	if err != nil {
		return "", err
	}
	for _, command := range commands {
		if name := processName(command); goToolProcesses[name] {
			return name, nil
		}
	}
	return "", nil
}

// processName takes the program name from a Windows image name ("go.exe") or a
// Unix command line ("/usr/local/go/bin/go build ./...").
func processName(command string) string {
	fields := strings.Fields(command)
	if len(fields) == 0 {
		return ""
	}
	name := strings.ToLower(fields[0])
	if i := strings.LastIndexAny(name, `/\`); i >= 0 {
		name = name[i+1:]
	}
	return strings.TrimSuffix(name, ".exe")
}

func processCommands(ctx context.Context) ([]string, error) {
	table, err := procmem.Snapshot(ctx, nil)
	if err != nil {
		return nil, err
	}
	all := table.All()
	commands := make([]string, 0, len(all))
	for _, p := range all {
		commands = append(commands, p.Command)
	}
	return commands, nil
}

func goCleanCache(ctx context.Context, dir string) error {
	ctx, cancel := context.WithTimeout(ctx, cleanTimeout)
	defer cancel()
	cmd := aoprocess.CommandContext(ctx, "go", "clean", "-cache")
	cmd.Env = append(os.Environ(), "GOCACHE="+dir)
	// Run from the cache itself so no go.mod can pull in a toolchain download.
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

var errSizeEnough = errors.New("size limit reached")

// dirSizeUpTo sums file sizes under dir and stops as soon as the sum passes
// stopAbove: all the limit needs to know. Links and junctions are not followed.
func dirSizeUpTo(dir string, stopAbove int64) (int64, error) {
	var total int64
	err := filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err != nil {
			// The cache changes underneath the walk; skip what vanished.
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		if !d.Type().IsRegular() {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil //nolint:nilerr // vanished between listing and stat
		}
		total += info.Size()
		if total > stopAbove {
			return errSizeEnough
		}
		return nil
	})
	if errors.Is(err, errSizeEnough) {
		err = nil
	}
	return total, err
}

func (l *GoCacheLimiter) readState() goCacheState {
	var state goCacheState
	raw, err := os.ReadFile(l.StatePath)
	if err != nil || json.Unmarshal(raw, &state) != nil {
		return goCacheState{}
	}
	return state
}

func (l *GoCacheLimiter) writeState(state goCacheState) {
	raw, err := json.Marshal(state)
	if err == nil {
		err = os.WriteFile(l.StatePath, raw, 0o600)
	}
	if err != nil {
		l.logger().Warn("go build cache limit: could not save the last check", "path", l.StatePath, "error", err)
	}
}

func (l *GoCacheLimiter) logger() *slog.Logger {
	if l.Logger == nil {
		return slog.New(slog.DiscardHandler)
	}
	return l.Logger
}
