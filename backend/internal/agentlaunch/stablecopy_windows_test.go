//go:build windows

package agentlaunch

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestStableCopyHelperProcess is the "old ao" of the test below: this test
// binary, started from the stable copy, which then just stays alive.
func TestStableCopyHelperProcess(t *testing.T) {
	if os.Getenv("AO_STABLECOPY_HELPER") != "1" {
		t.Skip("helper process")
	}
	time.Sleep(time.Minute)
}

// TestStableCopyRefreshesWhileTheOldAoRuns is the locked-file case: a chat is
// running the stable ao.exe while an update refreshes it. Windows will not
// overwrite or delete a running exe, so the refresh moves it aside.
func TestStableCopyRefreshesWhileTheOldAoRuns(t *testing.T) {
	t.Cleanup(func() { stableExecutable.Store(nil) })
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	program, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	base := time.Now().Add(-time.Hour)
	oldBuild := filepath.Join(home, "app-bin", "0.16.0-1-1", "daemon", "ao.exe")
	newBuild := filepath.Join(home, "app-bin", "0.16.3-2-2", "daemon", "ao.exe")
	for _, build := range []struct {
		path  string
		extra string
		when  time.Time
	}{{oldBuild, "", base}, {newBuild, "new build", base.Add(time.Minute)}} {
		if err := os.MkdirAll(filepath.Dir(build.path), 0o700); err != nil {
			t.Fatal(err)
		}
		// Trailing bytes after the image do not stop a PE file from starting.
		if err := os.WriteFile(build.path, append(append([]byte{}, program...), build.extra...), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(build.path, build.when, build.when); err != nil {
			t.Fatal(err)
		}
	}
	if ok, err := useStableCopy(home, oldBuild); err != nil || !ok {
		t.Fatalf("useStableCopy(old) = %v, %v", ok, err)
	}
	stable := stableCopyPath(home, oldBuild)

	// The chat's ao: running from the stable copy.
	cmd := exec.Command(stable, "-test.run=^TestStableCopyHelperProcess$")
	cmd.Env = append(os.Environ(), "AO_STABLECOPY_HELPER=1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _, _ = cmd.Process.Wait() })
	// Prove the file really is locked: a plain overwrite or delete must fail.
	if err := os.Remove(stable); err == nil {
		t.Fatal("expected the running ao.exe to refuse deletion")
	}

	if ok, err := useStableCopy(home, newBuild); err != nil || !ok {
		t.Fatalf("useStableCopy(new) with a running ao = %v, %v", ok, err)
	}
	if got := readFile(t, stable); !strings.HasSuffix(got, "new build") {
		t.Fatal("the stable ao.exe was not replaced while the old one runs")
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(stable), "ao.exe")); err != nil {
		t.Fatal(err)
	}
	// The running ao is neither killed nor lost: it sits next to the new one.
	if !hasLeftover(t, filepath.Dir(stable)) {
		t.Fatal("the running copy was removed instead of moved aside")
	}
	if cmd.ProcessState != nil {
		t.Fatal("the running ao exited")
	}

	// Once it has exited, the next start removes the moved copy.
	_ = cmd.Process.Kill()
	_, _ = cmd.Process.Wait()
	if err := refreshStableCopy(stable, newBuild); err != nil {
		t.Fatal(err)
	}
	if hasLeftover(t, filepath.Dir(stable)) {
		t.Fatal("the moved-aside copy was not cleaned up after the old ao exited")
	}
}

func hasLeftover(t *testing.T, dir string) bool {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".ao-old-") {
			return true
		}
	}
	return false
}
