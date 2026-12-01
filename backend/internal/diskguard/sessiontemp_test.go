package diskguard

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
)

// linkDir makes link point at the target directory: a junction on Windows,
// which needs no privilege, and a symlink elsewhere.
func linkDir(t *testing.T, target, link string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		if out, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
			t.Fatalf("mklink: %v: %s", err, out)
		}
		return
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func writeFile(t *testing.T, path string, size int) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, make([]byte, size), 0o600); err != nil {
		t.Fatal(err)
	}
}

// tempFixture is a SessionTempDir with the settings and the live sessions under
// the test's control. Removal starts switched off, as it does for the user.
type tempFixture struct {
	temp    *SessionTempDir
	dataDir string
	log     *bytes.Buffer
	autoOn  bool
	live    map[string]bool
	liveErr error
	removed []string
}

func newFixture(t *testing.T) *tempFixture {
	t.Helper()
	f := &tempFixture{dataDir: t.TempDir(), log: &bytes.Buffer{}, live: map[string]bool{}}
	f.temp = NewSessionTempDir(f.dataDir, SessionTempOptions{
		Remove: func(ctx context.Context, path string) error {
			f.removed = append(f.removed, path)
			return gitworktree.RemoveAll(ctx, path)
		},
		AutoClean: func(context.Context) (bool, error) { return f.autoOn, nil },
		Live:      func(_ context.Context, id string) (bool, error) { return f.live[id], f.liveErr },
		Logger:    slog.New(slog.NewTextHandler(f.log, nil)),
	})
	f.temp.renameBackoff = 0
	return f
}

// removalOn switches removal on, as the user does in Settings.
func (f *tempFixture) removalOn() *tempFixture { f.autoOn = true; return f }

// ensure creates the session's folder and records that its agent stopped, as
// Kill does once the stop is confirmed.
func (f *tempFixture) ensure(t *testing.T, id string) string {
	t.Helper()
	dir := f.ensureRunning(t, id)
	if err := f.temp.ConfirmStopped(id); err != nil {
		t.Fatalf("confirm stopped: %v", err)
	}
	return dir
}

// ensureRunning creates the folder of a session whose stop is not confirmed.
func (f *tempFixture) ensureRunning(t *testing.T, id string) string {
	t.Helper()
	dir, err := f.temp.Ensure(id)
	if err != nil {
		t.Fatalf("ensure: %v", err)
	}
	return dir
}

// discard asks for an ended session's folder to go and waits for the work.
func (f *tempFixture) discard(id string) error {
	err := f.temp.Discard(context.Background(), id)
	f.temp.Wait()
	return err
}

func assertMissing(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("%s still there (err = %v)", path, err)
	}
}

func assertThere(t *testing.T, paths ...string) {
	t.Helper()
	for _, path := range paths {
		if _, err := os.Lstat(path); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
	}
}

func deepPath(dir string) string {
	for len(dir) < 400 {
		dir = filepath.Join(dir, strings.Repeat("n", 40))
	}
	return dir
}

func TestSessionTempIsCreatedAndRemovedWhenRemovalIsOn(t *testing.T) {
	f := newFixture(t).removalOn()
	dir := f.ensure(t, "proj-1")
	if want := filepath.Join(f.dataDir, "temp", "proj-1"); dir != want {
		t.Fatalf("dir = %q, want %q", dir, want)
	}
	other := f.ensure(t, "proj-2")
	f.live["proj-2"] = true
	writeFile(t, filepath.Join(dir, "claude", "scratch.txt"), 10)

	if err := f.discard("proj-1"); err != nil {
		t.Fatal(err)
	}
	assertMissing(t, dir)
	assertThere(t, other)
	if !strings.Contains(f.log.String(), "removing folder") || !strings.Contains(f.log.String(), "removed folder") {
		t.Fatalf("removal not logged: %s", f.log)
	}
	if err := f.discard("proj-1"); err != nil {
		t.Fatalf("second discard: %v", err)
	}
}

// The owner's default: nothing is removed until removal is switched on, and the
// intent is logged once.
func TestSessionTempIsADryRunByDefault(t *testing.T) {
	f := newFixture(t)
	dir := f.ensure(t, "proj-1")
	writeFile(t, filepath.Join(dir, "scratch.txt"), 10)

	for range 3 {
		if err := f.discard("proj-1"); err != nil {
			t.Fatal(err)
		}
	}
	assertThere(t, dir, filepath.Join(dir, "scratch.txt"))
	if len(f.removed) != 0 {
		t.Fatalf("removed %v with removal off", f.removed)
	}
	if got := strings.Count(f.log.String(), "dry run, would remove"); got != 1 {
		t.Fatalf("dry run lines = %d: %s", got, f.log)
	}
	f.autoOn = true
	if err := f.discard("proj-1"); err != nil {
		t.Fatal(err)
	}
	assertMissing(t, dir)
}

func TestSessionTempSettingThatCannotBeReadKeeps(t *testing.T) {
	f := newFixture(t)
	f.temp.opts.AutoClean = func(context.Context) (bool, error) { return true, errors.New("db locked") }
	dir := f.ensure(t, "proj-1")
	if err := f.discard("proj-1"); err != nil {
		t.Fatal(err)
	}
	assertThere(t, dir)
}

func TestSessionTempRefusesUnusableIDs(t *testing.T) {
	f := newFixture(t).removalOn()
	for _, id := range []string{"", ".", "..", ".discarded", "a/b", `a\b`, "c:"} {
		if _, err := f.temp.Ensure(id); err == nil {
			t.Errorf("Ensure(%q) succeeded", id)
		}
		if err := f.temp.Discard(context.Background(), id); err == nil {
			t.Errorf("Discard(%q) succeeded", id)
		}
	}
}

func TestSessionTempNeverRemovesALiveSessionsFolder(t *testing.T) {
	f := newFixture(t).removalOn()
	dir := f.ensure(t, "proj-1")
	f.live["proj-1"] = true
	if err := f.discard("proj-1"); err == nil || !strings.Contains(err.Error(), "still live") {
		t.Fatalf("err = %v, want a kept live session", err)
	}
	assertThere(t, dir)

	// Liveness that cannot be established is also a keep.
	f.live["proj-1"] = false
	f.liveErr = errors.New("store unavailable")
	if err := f.discard("proj-1"); err == nil {
		t.Fatal("removed a folder whose session state is unknown")
	}
	assertThere(t, dir)
	f.liveErr = nil
	f.temp.opts.Live = nil
	if err := f.discard("proj-1"); err == nil {
		t.Fatal("removed a folder with no way to tell if it is live")
	}
	assertThere(t, dir)
}

func TestSessionTempOnlyRemovesFoldersAOCreated(t *testing.T) {
	f := newFixture(t).removalOn()
	theirs := filepath.Join(f.dataDir, "temp", "proj-1")
	writeFile(t, filepath.Join(theirs, "mine.txt"), 5)
	if _, err := f.temp.Ensure("proj-1"); err == nil {
		t.Fatal("Ensure adopted a folder AO did not make")
	}
	if err := f.discard("proj-1"); err == nil || !strings.Contains(err.Error(), "did not create") {
		t.Fatalf("err = %v, want a kept foreign folder", err)
	}
	assertThere(t, filepath.Join(theirs, "mine.txt"))

	// Another session's marker does not count either.
	dir := f.ensure(t, "proj-2")
	if err := os.WriteFile(filepath.Join(dir, ownerMarker), []byte("proj-9\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := f.discard("proj-2"); err == nil {
		t.Fatal("removed a folder marked for another session")
	}
	assertThere(t, dir)

	// A folder AO made is handed out again as it is.
	dir = f.ensure(t, "proj-3")
	writeFile(t, filepath.Join(dir, "work.txt"), 1)
	if again := f.ensure(t, "proj-3"); again != dir {
		t.Fatalf("second Ensure = %q, want %q", again, dir)
	}
	assertThere(t, filepath.Join(dir, "work.txt"))
}

// A worker may leave a lab worktree or clone in its temp folder; whatever work
// is in it must survive the session.
func TestSessionTempKeepsAFolderThatHoldsACheckout(t *testing.T) {
	for name, gitEntry := range map[string]string{
		"linked worktree": filepath.Join("ao-lab", ".git"),
		"clone":           filepath.Join("claude", "scratch", "clone", ".git", "HEAD"),
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t).removalOn()
			dir := f.ensure(t, "proj-1")
			writeFile(t, filepath.Join(dir, gitEntry), 5)
			work := filepath.Join(dir, "other.txt")
			writeFile(t, work, 5)

			err := f.discard("proj-1")
			if err == nil || !strings.Contains(err.Error(), "git checkout") {
				t.Fatalf("err = %v, want a kept checkout", err)
			}
			assertThere(t, filepath.Join(dir, gitEntry), work)
		})
	}
}

func TestSessionTempKeepsAFolderWithLocalFiles(t *testing.T) {
	for _, name := range []string{".env", ".env.local", "settings.local.json", "app.sqlite", "data.db"} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t).removalOn()
			dir := f.ensure(t, "proj-1")
			keep := filepath.Join(dir, "sub", name)
			writeFile(t, keep, 5)
			if err := f.discard("proj-1"); err == nil {
				t.Fatal("removed a folder with a local settings or data file")
			}
			assertThere(t, keep)
		})
	}
	// A template is not a secret.
	f := newFixture(t).removalOn()
	dir := f.ensure(t, "proj-2")
	writeFile(t, filepath.Join(dir, ".env.example"), 5)
	if err := f.discard("proj-2"); err != nil {
		t.Fatal(err)
	}
	assertMissing(t, dir)
}

// A junction or symlink inside keeps the whole folder, and is never followed.
func TestSessionTempKeepsAFolderWithAJunction(t *testing.T) {
	f := newFixture(t).removalOn()
	outside := t.TempDir()
	keep := filepath.Join(outside, "keep.txt")
	writeFile(t, keep, 5)
	dir := f.ensure(t, "proj-1")
	link := filepath.Join(dir, "junction")
	linkDir(t, outside, link)

	err := f.discard("proj-1")
	if err == nil || !strings.Contains(err.Error(), "link or junction") {
		t.Fatalf("err = %v, want a kept junction", err)
	}
	assertThere(t, dir, link, keep)
}

func TestSessionTempLeavesALinkedSessionFolderAlone(t *testing.T) {
	f := newFixture(t).removalOn()
	outside := t.TempDir()
	writeFile(t, filepath.Join(outside, "keep.txt"), 5)
	if err := os.MkdirAll(filepath.Join(f.dataDir, "temp"), 0o700); err != nil {
		t.Fatal(err)
	}
	linkDir(t, outside, filepath.Join(f.dataDir, "temp", "proj-1"))

	if _, err := f.temp.Ensure("proj-1"); err == nil {
		t.Fatal("Ensure handed out a linked folder")
	}
	if err := f.discard("proj-1"); err == nil {
		t.Fatal("Discard accepted a linked folder")
	}
	assertThere(t, filepath.Join(outside, "keep.txt"))
}

func TestSessionTempKeepsAFolderThatCannotBeFullyRead(t *testing.T) {
	f := newFixture(t).removalOn()
	dir := f.ensure(t, "proj-1")
	writeFile(t, filepath.Join(dir, "a.txt"), 5)
	f.temp.opts.Block = func(context.Context, string) string { return "x could not be fully read" }
	if err := f.discard("proj-1"); err == nil {
		t.Fatal("removed a folder the check could not read")
	}
	assertThere(t, filepath.Join(dir, "a.txt"))
}

// The checks run again on the folder once it is moved, right before it is
// unlinked: a checkout that shows up in between sends it back.
func TestSessionTempAsksAgainRightBeforeRemoving(t *testing.T) {
	f := newFixture(t).removalOn()
	dir := f.ensure(t, "proj-1")
	writeFile(t, filepath.Join(dir, "a.txt"), 5)
	calls := 0
	f.temp.opts.Block = func(context.Context, string) string {
		calls++
		if calls == 2 {
			return "it holds a git checkout (appeared meanwhile)"
		}
		return ""
	}
	if err := f.discard("proj-1"); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatalf("checked %d times, want before and after the move", calls)
	}
	if len(f.removed) != 0 {
		t.Fatalf("removed %v after a failed second check", f.removed)
	}
	assertThere(t, filepath.Join(dir, "a.txt"))
	if !strings.Contains(f.log.String(), "kept after the second check") {
		t.Fatalf("not logged: %s", f.log)
	}
}

func TestSessionTempSecondCheckSeesASessionThatWentLive(t *testing.T) {
	f := newFixture(t).removalOn()
	dir := f.ensure(t, "proj-1")
	writeFile(t, filepath.Join(dir, "a.txt"), 5)
	asked := 0
	f.temp.opts.Live = func(context.Context, string) (bool, error) {
		asked++
		return asked > 1, nil // restored between the checks
	}
	if err := f.discard("proj-1"); err != nil {
		t.Fatal(err)
	}
	if len(f.removed) != 0 {
		t.Fatalf("removed %v for a restored session", f.removed)
	}
	assertThere(t, filepath.Join(dir, "a.txt"))
}

func TestSessionTempRemovesLongPaths(t *testing.T) {
	f := newFixture(t).removalOn()
	dir := f.ensure(t, "proj-1")
	writeFile(t, filepath.Join(deepPath(dir), "leaf.txt"), 1)

	if err := f.discard("proj-1"); err != nil {
		t.Fatal(err)
	}
	assertMissing(t, dir)
}

// A long path is read in full too: a .env at the bottom of it keeps the folder.
func TestSessionTempSeesThroughALongPath(t *testing.T) {
	f := newFixture(t).removalOn()
	dir := f.ensure(t, "proj-1")
	keep := filepath.Join(deepPath(dir), ".env")
	writeFile(t, keep, 1)
	if err := f.discard("proj-1"); err == nil {
		t.Fatal("removed a folder with a .env at the bottom of a long path")
	}
	assertThere(t, keep)
}

func TestSessionTempInUseIsLeftInPlace(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("only Windows refuses to rename a directory with an open file")
	}
	f := newFixture(t).removalOn()
	f.temp.renameAttempts = 2
	dir := f.ensure(t, "proj-1")
	writeFile(t, filepath.Join(dir, "sub", "open.log"), 3)
	writeFile(t, filepath.Join(dir, "other.txt"), 3)
	held, err := os.Open(filepath.Join(dir, "sub", "open.log"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = held.Close() }()

	err = f.discard("proj-1")
	if err == nil || !strings.Contains(err.Error(), "in use") {
		t.Fatalf("err = %v, want in use", err)
	}
	// Nothing at all was removed.
	assertThere(t, filepath.Join(dir, "sub", "open.log"), filepath.Join(dir, "other.txt"))
	if err := held.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.discard("proj-1"); err != nil {
		t.Fatal(err)
	}
	assertMissing(t, dir)
}

func leftover(t *testing.T, dataDir string) string {
	t.Helper()
	left := filepath.Join(dataDir, "temp", discardedName, "proj-1-1")
	if err := os.MkdirAll(left, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, marker := range []string{ownerMarker, stopMarker} {
		if err := os.WriteFile(filepath.Join(left, marker), []byte("proj-1\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return left
}

func TestSessionTempSweepsLeftoversFromAPreviousRunOnlyWhenOn(t *testing.T) {
	for _, on := range []bool{false, true} {
		dataDir := t.TempDir()
		left := leftover(t, dataDir)
		writeFile(t, filepath.Join(left, "f"), 1)
		NewSessionTempDir(dataDir, SessionTempOptions{
			Remove:    gitworktree.RemoveAll,
			AutoClean: func(context.Context) (bool, error) { return on, nil },
			Live:      func(context.Context, string) (bool, error) { return false, nil },
		}).Wait()
		if on {
			assertMissing(t, left)
		} else {
			assertThere(t, filepath.Join(left, "f"))
		}
	}
}

// A leftover of an earlier run goes through the same checks as any folder.
func TestSessionTempSweepKeepsWhatFailsTheChecks(t *testing.T) {
	dataDir := t.TempDir()
	left := leftover(t, dataDir)
	writeFile(t, filepath.Join(left, "lab", ".git"), 1)
	NewSessionTempDir(dataDir, SessionTempOptions{
		Remove:    gitworktree.RemoveAll,
		AutoClean: func(context.Context) (bool, error) { return true, nil },
		Live:      func(context.Context, string) (bool, error) { return false, nil },
	}).Wait()
	assertThere(t, filepath.Join(left, "lab", ".git"))
}

// Nothing is removed without AO's record that the agent stopped: a session that
// ended on its own, or whose stop could not be confirmed, keeps its folder.
func TestSessionTempIsKeptWithoutAConfirmedStop(t *testing.T) {
	f := newFixture(t).removalOn()
	dir := f.ensureRunning(t, "proj-1")
	writeFile(t, filepath.Join(dir, "scratch.txt"), 1)
	err := f.discard("proj-1")
	if err == nil || !strings.Contains(err.Error(), "no confirmation") {
		t.Fatalf("err = %v, want a kept folder", err)
	}
	assertThere(t, dir, filepath.Join(dir, "scratch.txt"))
	if len(f.removed) != 0 {
		t.Fatalf("removed %v", f.removed)
	}
}

// The confirmation is stored in the folder, so a later retry, even by a new
// daemon, still knows; and a retry that never had it still keeps the folder.
func TestSessionTempConfirmationSurvivesARestartAndIsVoidedByAStart(t *testing.T) {
	f := newFixture(t).removalOn()
	dir := f.ensure(t, "proj-1")
	other := f.ensureRunning(t, "proj-2")

	restarted := NewSessionTempDir(f.dataDir, f.temp.opts)
	if err := restarted.Discard(context.Background(), "proj-2"); err == nil {
		t.Fatal("a daemon that restarted removed a folder whose stop was never confirmed")
	}
	assertThere(t, other)

	// The session starts again: the earlier confirmation no longer counts.
	if _, err := restarted.Ensure("proj-1"); err != nil {
		t.Fatal(err)
	}
	if err := restarted.Discard(context.Background(), "proj-1"); err == nil {
		t.Fatal("removed the folder of a session that started again")
	}
	restarted.Wait()
	assertThere(t, dir)

	// Stopped and confirmed again, the retry goes through.
	if err := restarted.ConfirmStopped("proj-1"); err != nil {
		t.Fatal(err)
	}
	if err := restarted.Discard(context.Background(), "proj-1"); err != nil {
		t.Fatal(err)
	}
	restarted.Wait()
	assertMissing(t, dir)
}

func TestSessionTempConfirmationOnlyInAFolderAOMade(t *testing.T) {
	f := newFixture(t).removalOn()
	theirs := filepath.Join(f.dataDir, "temp", "proj-1")
	writeFile(t, filepath.Join(theirs, "mine.txt"), 1)
	if err := f.temp.ConfirmStopped("proj-1"); err == nil {
		t.Fatal("wrote a confirmation into a folder AO did not make")
	}
	assertMissing(t, filepath.Join(theirs, stopMarker))
	// No folder at all is nothing to protect.
	if err := f.temp.ConfirmStopped("proj-2"); err != nil {
		t.Fatal(err)
	}
	// A marker for another session does not count.
	dir := f.ensureRunning(t, "proj-3")
	if err := os.WriteFile(filepath.Join(dir, stopMarker), []byte("proj-9\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := f.discard("proj-3"); err == nil {
		t.Fatal("removed a folder confirmed for another session")
	}
	assertThere(t, dir)
}
