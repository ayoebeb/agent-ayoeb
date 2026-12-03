package disk

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const gib = int64(1) << 30

// goCache builds a build cache the way Go does: the README, two-hex shards of
// files named by hash, and log.txt.
func goCache(t *testing.T, dir string) string {
	t.Helper()
	hash := strings.Repeat("ab", 32)
	writeFile(t, filepath.Join(dir, "ab", hash+"-a"), 10)
	writeFile(t, filepath.Join(dir, "ab", hash+"-d"), 10)
	writeFile(t, filepath.Join(dir, "ff", "ff"+strings.Repeat("0f", 31)+"-d"), 10)
	writeFile(t, filepath.Join(dir, "log.txt"), 5)
	writeFile(t, filepath.Join(dir, "trim.txt"), 5)
	if err := os.WriteFile(filepath.Join(dir, "README"), []byte(goCacheReadme+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return hash
}

// Everything `go clean -cache` would delete is looked at by name, so a checkout
// or .env someone left in the cache is never called Go's.
func TestGoCacheBlockLooksAtEveryEntryGoWouldDelete(t *testing.T) {
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "keep.txt"), 5)
	for name, change := range map[string]func(dir, hash string){
		"a git checkout in a shard":  func(dir, _ string) { writeFile(t, filepath.Join(dir, "ab", "lab", ".git", "HEAD"), 1) },
		"a .git file":                func(dir, _ string) { writeFile(t, filepath.Join(dir, "ab", ".git"), 1) },
		"a .env file":                func(dir, _ string) { writeFile(t, filepath.Join(dir, "ab", ".env"), 1) },
		"a settings file":            func(dir, _ string) { writeFile(t, filepath.Join(dir, "ff", "settings.local.json"), 1) },
		"a subfolder in a shard":     func(dir, hash string) { writeFile(t, filepath.Join(dir, "ab", hash, "x"), 1) },
		"an empty folder in a shard": func(dir, hash string) { _ = os.Mkdir(filepath.Join(dir, "ab", hash+"-a-x"), 0o700) },
		"a name that is too short":   func(dir, _ string) { writeFile(t, filepath.Join(dir, "ab", "abcd-a"), 1) },
		"upper case hex":             func(dir, _ string) { writeFile(t, filepath.Join(dir, "ab", strings.Repeat("CD", 32)+"-a"), 1) },
		"a wrong suffix":             func(dir, hash string) { writeFile(t, filepath.Join(dir, "ab", hash+"-x"), 1) },
		"a leftover temp file":       func(dir, hash string) { writeFile(t, filepath.Join(dir, "ab", hash+"-a.tmp"), 1) },
		"a shard that is a file":     func(dir, _ string) { writeFile(t, filepath.Join(dir, "cd"), 1) },
		"a junction as a shard":      func(dir, _ string) { linkDir(t, outside, filepath.Join(dir, "cd")) },
		"a junction in a shard":      func(dir, hash string) { linkDir(t, outside, filepath.Join(dir, "ab", hash+"-x")) },
		"log.txt as a folder": func(dir, _ string) {
			_ = os.Remove(filepath.Join(dir, "log.txt"))
			writeFile(t, filepath.Join(dir, "log.txt", "lab", ".git", "HEAD"), 1)
		},
		"log.txt holding a .env": func(dir, _ string) {
			_ = os.Remove(filepath.Join(dir, "log.txt"))
			writeFile(t, filepath.Join(dir, "log.txt", ".env"), 1)
		},
		"log.txt as a junction": func(dir, _ string) {
			_ = os.Remove(filepath.Join(dir, "log.txt"))
			linkDir(t, outside, filepath.Join(dir, "log.txt"))
		},
		"the README taken away":     func(dir, _ string) { _ = os.Remove(filepath.Join(dir, "README")) },
		"a README that is not Go's": func(dir, _ string) { _ = os.WriteFile(filepath.Join(dir, "README"), []byte("hello"), 0o600) },
	} {
		t.Run(name, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "gocache")
			hash := goCache(t, dir)
			if why := GoCacheBlock(dir); why != "" {
				t.Fatalf("a cache made of Go's own files is blocked: %s", why)
			}
			change(dir, hash)
			if why := GoCacheBlock(dir); why == "" {
				t.Fatal("the cache would be cleared")
			}
		})
	}
	if _, err := os.Stat(filepath.Join(outside, "keep.txt")); err != nil {
		t.Fatalf("a link was followed: %v", err)
	}
	// Entries `go clean -cache` leaves alone are not looked at.
	dir := filepath.Join(t.TempDir(), "gocache")
	goCache(t, dir)
	writeFile(t, filepath.Join(dir, "fuzz", "keep.txt"), 5)
	if why := GoCacheBlock(dir); why != "" {
		t.Fatalf("a folder the command does not touch blocked the cache: %s", why)
	}
	if why := GoCacheBlock(filepath.Join(dir, "missing")); why == "" {
		t.Fatal("a missing cache was allowed")
	}
}

// The report sets the cache against the user's limit and says what a cleanup
// would do; nothing is changed.
func TestGoCacheLeftoverIsJudgedAgainstTheLimit(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "ao", "data")
	dir := filepath.Join(root, "ao", "tools", "gocache")
	goCache(t, dir)
	limit := 10
	service := New(context.Background(), Deps{
		Store: &fakeStore{}, DataDir: data, HomeDir: filepath.Join(root, "home"), GoCacheDir: dir,
		GoCacheLimitGB: func(context.Context) (int, error) { return limit, nil },
	})
	report := func(bytes int64, unknown bool) *Report {
		return &Report{Caches: []Item{{Key: "go_build", Path: dir, Bytes: bytes, SizeUnknown: unknown}}}
	}
	judge := func(r *Report) Leftover {
		t.Helper()
		l, ok := service.goCacheLeftover(context.Background(), r)
		if !ok || l.Kind != LeftoverGoCache {
			t.Fatalf("not listed: %+v", l)
		}
		return l
	}

	if l := judge(report(4*gib, false)); l.Cleanup != CleanupKept || !strings.Contains(l.KeptBecause, "under the limit") || !strings.Contains(l.Reason, "4.0 GB of the 10 GB") {
		t.Fatalf("under the limit: %+v", l)
	}
	if l := judge(report(34*gib, false)); l.Cleanup != CleanupWouldRemove || l.KeptBecause != "" {
		t.Fatalf("over the limit: %+v", l)
	}
	if l := judge(report(34*gib, true)); l.Cleanup != CleanupKept || !strings.Contains(l.KeptBecause, "measured in full") {
		t.Fatalf("unknown size: %+v", l)
	}
	writeFile(t, filepath.Join(dir, "ab", ".env"), 1)
	if l := judge(report(34*gib, false)); l.Cleanup != CleanupKept || !strings.Contains(l.KeptBecause, ".env") {
		t.Fatalf("an entry Go did not name: %+v", l)
	}
	limit = 0
	if l := judge(report(34*gib, false)); l.Cleanup != CleanupKept || !strings.Contains(l.KeptBecause, "no limit") {
		t.Fatalf("no limit: %+v", l)
	}
	// No cache measured, nothing to list.
	if _, ok := service.goCacheLeftover(context.Background(), &Report{}); ok {
		t.Fatal("listed a cache that is not there")
	}
	assertExists(t, filepath.Join(dir, "ab", ".env"))
}

func assertExists(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); err != nil {
		t.Fatal(err)
	}
}

// Go opens the exact path log.txt: on a case-insensitive volume a folder named
// LOG.TXT is that path, so the check looks at the path, not at a name match.
func TestGoCacheBlockUsesTheExactPathsGoOpens(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "gocache")
	goCache(t, dir)
	if err := os.Remove(filepath.Join(dir, "log.txt")); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(dir, "LOG.TXT", ".env"), 1)
	_, folded := os.Lstat(filepath.Join(dir, "log.txt"))
	why := GoCacheBlock(dir)
	if folded == nil && why == "" {
		t.Fatal("LOG.TXT is log.txt here, yet the cache would be cleared")
	}
	if folded != nil && why != "" {
		t.Fatalf("a different name on a case-sensitive volume blocked the cache: %s", why)
	}
	// The same for a shard.
	dir = filepath.Join(t.TempDir(), "gocache")
	goCache(t, dir)
	writeFile(t, filepath.Join(dir, "CD", ".env"), 1)
	_, folded = os.Lstat(filepath.Join(dir, "cd"))
	if why := GoCacheBlock(dir); (folded == nil) != (why != "") {
		t.Fatalf("shard CD: case-folded = %v, blocked = %q", folded == nil, why)
	}
}

// The README is checked as a plain file before it is opened and only its first
// bytes are read, so a big or odd README cannot stall the report.
func TestGoCacheBlockReadsOnlyTheReadmeSignature(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "gocache")
	goCache(t, dir)
	big := goCacheReadme + "\n" + strings.Repeat("x", 4<<20)
	if err := os.WriteFile(filepath.Join(dir, "README"), []byte(big), 0o600); err != nil {
		t.Fatal(err)
	}
	if why := GoCacheBlock(dir); why != "" {
		t.Fatalf("a README that starts with Go's text is blocked: %s", why)
	}
	// A README that is a link is not a plain file.
	target := filepath.Join(t.TempDir(), "README")
	if err := os.WriteFile(target, []byte(goCacheReadme), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, "README")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(dir, "README")); err != nil {
		t.Skipf("no symlinks here: %v", err)
	}
	if why := GoCacheBlock(dir); why == "" {
		t.Fatal("a README that is a link was accepted")
	}
}

func removeFile(path string) error { return os.Remove(path) }
