package diskguard

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// limiterFixture drives GoCacheLimiter with a fake size, process list and
// clean, on a temp directory: no test can reach a real build cache.
type limiterFixture struct {
	limiter   *GoCacheLimiter
	log       *bytes.Buffer
	now       time.Time
	size      int64
	processes []string
	settings  GoCacheSettings
	measured  int
	cleaned   []string
}

func newLimiterFixture(t *testing.T) *limiterFixture {
	t.Helper()
	root := t.TempDir()
	f := &limiterFixture{
		log:      &bytes.Buffer{},
		now:      time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC),
		size:     34 * gib,
		settings: GoCacheSettings{LimitGB: 10, AutoClean: true},
	}
	dir := filepath.Join(root, "gocache")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "README"), []byte(goCacheReadme+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.limiter = &GoCacheLimiter{
		CacheDir:  dir,
		StatePath: filepath.Join(root, "state.json"),
		Settings:  func(context.Context) (GoCacheSettings, error) { return f.settings, nil },
		Logger:    slog.New(slog.NewTextHandler(f.log, nil)),
		Now:       func() time.Time { return f.now },
		Size: func(string, int64) (int64, error) {
			f.measured++
			return f.size, nil
		},
		Processes: func(context.Context) ([]string, error) { return f.processes, nil },
		Clean: func(_ context.Context, dir string) error {
			f.cleaned = append(f.cleaned, dir)
			return nil
		},
	}
	return f
}

func (f *limiterFixture) check(t *testing.T) {
	t.Helper()
	if err := f.limiter.Check(context.Background()); err != nil {
		t.Fatalf("check: %v", err)
	}
}

func TestGoCacheLimiterCleansOverTheLimitAndLogsIt(t *testing.T) {
	f := newLimiterFixture(t)
	f.processes = []string{"gopls.exe", "node.exe", "golangci-lint"}
	f.check(t)
	if len(f.cleaned) != 1 || f.cleaned[0] != f.limiter.CacheDir {
		t.Fatalf("cleaned = %v", f.cleaned)
	}
	if !strings.Contains(f.log.String(), "build cache removed") {
		t.Fatalf("removal not logged: %s", f.log)
	}
	f.check(t)
	if len(f.cleaned) != 1 {
		t.Fatalf("cleaned again the same day: %v", f.cleaned)
	}
}

func TestGoCacheLimiterLeavesASmallCacheAndAnOffLimit(t *testing.T) {
	f := newLimiterFixture(t)
	f.size = 10 * gib
	f.check(t)
	f.settings.LimitGB = 0
	f.size = 99 * gib
	f.check(t)
	if len(f.cleaned) != 0 || f.measured != 1 {
		t.Fatalf("cleaned = %v, measured = %d", f.cleaned, f.measured)
	}
}

func TestGoCacheLimiterDryRunOnlyLogsOnce(t *testing.T) {
	f := newLimiterFixture(t)
	f.settings.AutoClean = false
	f.check(t)
	f.check(t)
	if len(f.cleaned) != 0 {
		t.Fatalf("dry run cleaned %v", f.cleaned)
	}
	if got := strings.Count(f.log.String(), "dry run"); got != 1 {
		t.Fatalf("dry run lines = %d: %s", got, f.log)
	}
}

func TestGoCacheLimiterWaitsWhileGoRuns(t *testing.T) {
	for _, command := range []string{"go.exe", "/usr/local/go/bin/go build ./...", "compile.exe", "link", "vet.exe"} {
		t.Run(command, func(t *testing.T) {
			f := newLimiterFixture(t)
			f.processes = []string{"explorer.exe", command}
			f.check(t)
			if len(f.cleaned) != 0 {
				t.Fatalf("cleaned while %q ran", command)
			}
			// Once go is gone the next tick cleans; the removal measures right before it.
			f.processes = nil
			f.now = f.now.Add(time.Hour)
			f.check(t)
			if len(f.cleaned) != 1 || f.measured != 3 {
				t.Fatalf("cleaned = %v, measured = %d", f.cleaned, f.measured)
			}
		})
	}
}

func TestGoCacheLimiterDoesNotCleanWhenProcessesAreUnknown(t *testing.T) {
	f := newLimiterFixture(t)
	f.limiter.Processes = func(context.Context) ([]string, error) { return nil, errors.New("no snapshot") }
	if err := f.limiter.Check(context.Background()); err == nil {
		t.Fatal("want an error")
	}
	if len(f.cleaned) != 0 {
		t.Fatalf("cleaned = %v", f.cleaned)
	}
}

func TestGoCacheLimiterMeasuresOnceADayAcrossRestarts(t *testing.T) {
	f := newLimiterFixture(t)
	f.size = gib
	f.check(t)
	f.now = f.now.Add(23 * time.Hour)
	restarted := *f.limiter
	if err := restarted.Check(context.Background()); err != nil {
		t.Fatal(err)
	}
	if f.measured != 1 {
		t.Fatalf("measured = %d within a day", f.measured)
	}
	f.now = f.now.Add(time.Hour)
	f.check(t)
	if f.measured != 2 {
		t.Fatalf("measured = %d after a day", f.measured)
	}
}

func TestGoCacheLimiterRefusesALinkedCacheDir(t *testing.T) {
	f := newLimiterFixture(t)
	target := t.TempDir()
	link := filepath.Join(t.TempDir(), "gocache")
	linkDir(t, target, link)
	f.limiter.CacheDir = link
	if err := f.limiter.Check(context.Background()); err == nil {
		t.Fatal("want a refusal")
	}
	if f.measured != 0 || len(f.cleaned) != 0 {
		t.Fatalf("followed the link: measured = %d, cleaned = %v", f.measured, f.cleaned)
	}
}

func TestDirSizeStopsAtTheLimitAndSkipsLinks(t *testing.T) {
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "big"), 4096)
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "00", "a"), 100)
	linkDir(t, outside, filepath.Join(dir, "linked"))

	size, err := dirSizeUpTo(dir, 1<<20)
	if err != nil || size != 100 {
		t.Fatalf("size = %d, err = %v; want 100", size, err)
	}
	writeFile(t, filepath.Join(dir, "01", "b"), 100)
	size, err = dirSizeUpTo(dir, 50)
	if err != nil || size != 100 {
		t.Fatalf("early stop size = %d, err = %v", size, err)
	}
}

func TestGoCacheDirSitsNextToTheDataDir(t *testing.T) {
	home := filepath.Join("C:", "u", ".ao")
	want := filepath.Join(home, "tools", "gocache")
	if got := GoCacheDir(filepath.Join(home, "data") + string(filepath.Separator)); got != want {
		t.Fatalf("GoCacheDir = %q, want %q", got, want)
	}
}

func TestGoCacheLimiterKeepsAFolderGoDidNotMake(t *testing.T) {
	f := newLimiterFixture(t)
	if err := os.Remove(filepath.Join(f.limiter.CacheDir, "README")); err != nil {
		t.Fatal(err)
	}
	f.check(t)
	if len(f.cleaned) != 0 || !strings.Contains(f.log.String(), "cache kept") {
		t.Fatalf("cleaned = %v, log = %s", f.cleaned, f.log)
	}
}

func TestGoCacheLimiterKeepsACacheWithALinkInside(t *testing.T) {
	f := newLimiterFixture(t)
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "keep.txt"), 5)
	linkDir(t, outside, filepath.Join(f.limiter.CacheDir, "00"))
	f.check(t)
	if len(f.cleaned) != 0 || !strings.Contains(f.log.String(), "link, junction or file") {
		t.Fatalf("cleaned = %v, log = %s", f.cleaned, f.log)
	}
	if _, err := os.Stat(filepath.Join(outside, "keep.txt")); err != nil {
		t.Fatalf("the link was followed: %v", err)
	}
}

func TestGoCacheLimiterKeepsAnUnlistableCache(t *testing.T) {
	f := newLimiterFixture(t)
	f.limiter.CacheDir = filepath.Join(f.limiter.CacheDir, "missing")
	if why := cacheBlock(f.limiter.CacheDir); why == "" {
		t.Fatal("a cache that cannot be read was allowed")
	}
}

// The verdict is up to a day old; what the removal acts on is not.
func TestGoCacheLimiterAsksAgainRightBeforeRemoving(t *testing.T) {
	t.Run("the cache shrank", func(t *testing.T) {
		f := newLimiterFixture(t)
		f.processes = []string{"go.exe"}
		f.check(t)
		f.size = gib
		f.processes = nil
		f.now = f.now.Add(time.Hour)
		f.check(t)
		if len(f.cleaned) != 0 {
			t.Fatalf("cleaned a cache that is under the limit: %v", f.cleaned)
		}
	})
	t.Run("removal was switched off", func(t *testing.T) {
		f := newLimiterFixture(t)
		f.processes = []string{"go.exe"}
		f.check(t)
		f.settings.AutoClean = false
		f.processes = nil
		f.now = f.now.Add(time.Hour)
		f.check(t)
		if len(f.cleaned) != 0 {
			t.Fatalf("cleaned after removal was switched off: %v", f.cleaned)
		}
	})
	t.Run("the size cannot be measured", func(t *testing.T) {
		f := newLimiterFixture(t)
		f.processes = []string{"go.exe"}
		f.check(t)
		f.limiter.Size = func(string, int64) (int64, error) { return 0, errors.New("unreadable") }
		f.processes = nil
		f.now = f.now.Add(time.Hour)
		if err := f.limiter.Check(context.Background()); err == nil {
			t.Fatal("want an error")
		}
		if len(f.cleaned) != 0 {
			t.Fatalf("cleaned a cache it could not measure: %v", f.cleaned)
		}
	})
}

// Off by default means off: with the setting at its default nothing is removed
// however far over the limit the cache is, and the intent is logged.
func TestGoCacheLimiterDefaultsToADryRun(t *testing.T) {
	f := newLimiterFixture(t)
	f.settings = GoCacheSettings{LimitGB: 10}
	f.size = 500 * gib
	f.check(t)
	if len(f.cleaned) != 0 || !strings.Contains(f.log.String(), "dry run") {
		t.Fatalf("cleaned = %v, log = %s", f.cleaned, f.log)
	}
}

// go clean -cache removes every two-hex shard whole, so each entry in one is
// looked at by name; nothing but Go's own file names may be in there.
func TestCacheBlockLooksAtEveryEntryGoWouldDelete(t *testing.T) {
	hash := strings.Repeat("ab", 32)
	build := func(t *testing.T) string {
		t.Helper()
		f := newLimiterFixture(t)
		dir := f.limiter.CacheDir
		writeFile(t, filepath.Join(dir, "ab", hash+"-a"), 10)
		writeFile(t, filepath.Join(dir, "ab", hash+"-d"), 10)
		writeFile(t, filepath.Join(dir, "ff", strings.Repeat("0f", 32)+"-d"), 10)
		// Not removed by go clean -cache, so not looked at.
		writeFile(t, filepath.Join(dir, "trim.txt"), 5)
		writeFile(t, filepath.Join(dir, "fuzz", "keep.txt"), 5)
		return dir
	}
	if why := cacheBlock(build(t)); why != "" {
		t.Fatalf("a cache made of Go's own files is kept: %s", why)
	}
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "keep.txt"), 5)
	for name, change := range map[string]func(dir string){
		"a git checkout":         func(dir string) { writeFile(t, filepath.Join(dir, "ab", "lab", ".git", "HEAD"), 1) },
		"a .git file":            func(dir string) { writeFile(t, filepath.Join(dir, "ab", ".git"), 1) },
		"a .env file":            func(dir string) { writeFile(t, filepath.Join(dir, "ab", ".env"), 1) },
		"a settings file":        func(dir string) { writeFile(t, filepath.Join(dir, "ff", "settings.local.json"), 1) },
		"a subfolder":            func(dir string) { writeFile(t, filepath.Join(dir, "ab", hash, "x"), 1) },
		"an empty subfolder":     func(dir string) { _ = os.Mkdir(filepath.Join(dir, "ab", hash+"-a-x"), 0o700) },
		"a name too short":       func(dir string) { writeFile(t, filepath.Join(dir, "ab", "abcd-a"), 1) },
		"upper case hex":         func(dir string) { writeFile(t, filepath.Join(dir, "ab", strings.Repeat("CD", 32)+"-a"), 1) },
		"a wrong suffix":         func(dir string) { writeFile(t, filepath.Join(dir, "ab", hash+"-x"), 1) },
		"a leftover temp":        func(dir string) { writeFile(t, filepath.Join(dir, "ab", hash+"-a.tmp"), 1) },
		"a shard that is a file": func(dir string) { writeFile(t, filepath.Join(dir, "cd"), 1) },
		"a junction as a shard":  func(dir string) { linkDir(t, outside, filepath.Join(dir, "cd")) },
		"a junction in a shard":  func(dir string) { linkDir(t, outside, filepath.Join(dir, "ab", hash+"-x")) },
	} {
		t.Run(name, func(t *testing.T) {
			dir := build(t)
			change(dir)
			if why := cacheBlock(dir); why == "" {
				t.Fatal("the cache would be cleared")
			}
		})
	}
	assertThere(t, filepath.Join(outside, "keep.txt"))
}

func TestGoCacheLimiterKeepsTheWholeCacheForOneUnknownEntry(t *testing.T) {
	f := newLimiterFixture(t)
	writeFile(t, filepath.Join(f.limiter.CacheDir, "ab", strings.Repeat("ab", 32)+"-a"), 10)
	writeFile(t, filepath.Join(f.limiter.CacheDir, "ab", ".env"), 1)
	f.check(t)
	if len(f.cleaned) != 0 || !strings.Contains(f.log.String(), "cache kept") {
		t.Fatalf("cleaned = %v, log = %s", f.cleaned, f.log)
	}
}
