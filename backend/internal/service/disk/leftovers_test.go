package disk

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/diskguard"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// age backdates path and everything in it.
func age(t *testing.T, path string, by time.Duration) {
	t.Helper()
	when := time.Now().Add(-by)
	var paths []string
	if err := filepath.WalkDir(path, func(p string, _ os.DirEntry, err error) error {
		paths = append(paths, p)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	for i := len(paths) - 1; i >= 0; i-- {
		if err := os.Chtimes(paths[i], when, when); err != nil {
			t.Fatal(err)
		}
	}
}

// markSessionTemp marks a folder as one AO made for the session.
func markSessionTemp(t *testing.T, dir, session string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, diskguard.SessionTempMarker), []byte(session+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestReportListsOldLeftoversAndChangesNothing(t *testing.T) {
	f := newFixture(t)
	temp := filepath.Join(f.root, "temp")
	const (
		endedID  = "11111111-1111-1111-1111-111111111111"
		freshID  = "22222222-2222-2222-2222-222222222222"
		openID   = "33333333-3333-3333-3333-333333333333"
		foreign  = "44444444-4444-4444-4444-444444444444"
		old      = 10 * 24 * time.Hour
		oneMonth = 30 * 24 * time.Hour
	)
	scratch := func(id string, by time.Duration) string {
		dir := filepath.Join(temp, "claude", "projecthash", id)
		writeFile(t, filepath.Join(dir, "scratchpad", "note.txt"), 100)
		age(t, dir, by)
		return dir
	}
	ended := scratch(endedID, old)
	scratch(freshID, time.Hour)
	scratch(openID, old)
	scratch(foreign, old)

	session := func(id, agentID string, terminated bool) {
		f.store.sessions = append(f.store.sessions, domain.SessionRecord{
			ID: domain.SessionID(id), ProjectID: "proj", IsTerminated: terminated,
			Metadata: domain.SessionMetadata{AgentSessionID: agentID},
		})
	}
	session("proj-1", endedID, true)
	session("proj-2", freshID, true)
	session("proj-3", openID, true)
	session("proj-4", openID, false) // the same scratch folder, resumed

	// A recent cache is listed because agents leave it; a recent test folder is not.
	cache := filepath.Join(temp, "ao18-gocache")
	writeFile(t, filepath.Join(cache, "blob"), 10)
	oldTest := filepath.Join(temp, "ao-remotes-abc")
	writeFile(t, filepath.Join(oldTest, "f"), 10)
	age(t, oldTest, oneMonth)
	writeFile(t, filepath.Join(temp, "ao-updater-new", "f"), 10)
	writeFile(t, filepath.Join(temp, "unrelated", "f"), 10)

	// daemon.log is listed with its size once it is large; a small one is not.
	// The log is the one the desktop writes, in the home folder, wherever the data
	// dir is; a daemon.log next to the data dir is not it.
	oldLog := filepath.Join(f.root, "home", ".ao", "daemon.log")
	writeFile(t, filepath.Join(filepath.Dir(f.data), "daemon.log"), 1)
	if err := os.Truncate(filepath.Join(filepath.Dir(f.data), "daemon.log"), daemonLogListBytes); err != nil {
		t.Fatal(err)
	}
	writeFile(t, oldLog, 1)
	if err := os.Truncate(oldLog, daemonLogListBytes); err != nil {
		t.Fatal(err)
	}
	// The older log the desktop app keeps after a rotation is listed too, so a
	// big log from before the size limit stays visible.
	olderLog := oldLog + daemonLogOlderSuffix
	writeFile(t, olderLog, 1)
	if err := os.Truncate(olderLog, daemonLogListBytes+5); err != nil {
		t.Fatal(err)
	}

	leftBehind := filepath.Join(f.data, "temp", "proj-1")
	writeFile(t, filepath.Join(leftBehind, "f"), 10)
	markSessionTemp(t, leftBehind, "proj-1")
	// An ended session's folder with a .env in it, one AO did not make, and a
	// junction: all kept, each for its own reason.
	withEnv := filepath.Join(f.data, "temp", "proj-2")
	writeFile(t, filepath.Join(withEnv, "sub", ".env"), 5)
	markSessionTemp(t, withEnv, "proj-2")
	foreignTemp := filepath.Join(f.data, "temp", "proj-3")
	writeFile(t, filepath.Join(foreignTemp, "f"), 5)
	// An ended chat session, like any ended session: no record that it stopped.
	chatTemp := filepath.Join(f.data, "temp", "proj-5")
	writeFile(t, filepath.Join(chatTemp, "f"), 5)
	markSessionTemp(t, chatTemp, "proj-5")
	f.store.sessions = append(f.store.sessions, domain.SessionRecord{ID: "proj-5", ProjectID: "proj", IsTerminated: true, Mode: domain.SessionModeChat})
	writeFile(t, filepath.Join(f.data, "temp", "proj-4", "f"), 10)

	before := snapshot(t, temp)
	report := f.report(t)
	if after := snapshot(t, temp); strings.Join(after, "\n") != strings.Join(before, "\n") {
		t.Fatal("the report changed the temp folder")
	}

	got := map[string]Leftover{}
	for _, item := range report.Leftovers {
		if item.Reason == "" {
			t.Errorf("no reason for %s", item.Path)
		}
		got[item.Path] = item
	}
	for path, kind := range map[string]LeftoverKind{
		ended:                       LeftoverClaudeScratch,
		cache:                       LeftoverCloneOrCache,
		filepath.Join(temp, "ao-*"): LeftoverTestFolder,
		leftBehind:                  LeftoverSessionTemp,
		oldLog:                      LeftoverDaemonLog,
	} {
		if got[path].Kind != kind {
			t.Errorf("%s: kind = %q, want %q", path, got[path].Kind, kind)
		}
	}
	if len(got) != 9 {
		t.Fatalf("leftovers = %+v", report.Leftovers)
	}
	// What a cleanup would do: every check passes only for the scratch folder; each
	// other one is kept for its own reason, an ended session's temp folder too,
	// for as long as nothing records that its agent stopped.
	for path, want := range map[string]struct {
		cleanup Cleanup
		because string
	}{
		ended:                       {CleanupWouldRemove, ""},
		leftBehind:                  {CleanupKept, "does not record that the session's agent stopped"},
		cache:                       {CleanupKept, "cannot tell what still uses it"},
		filepath.Join(temp, "ao-*"): {CleanupKept, "not checked one by one"},
		withEnv:                     {CleanupKept, ".env"},
		foreignTemp:                 {CleanupKept, "did not create it"},
		chatTemp:                    {CleanupKept, "does not record that the session's agent stopped"},
		oldLog:                      {CleanupKept, "never removes its daemon logs"},
		olderLog:                    {CleanupKept, "never removes its daemon logs"},
	} {
		item, ok := got[path]
		if !ok {
			t.Errorf("%s is not listed", path)
			continue
		}
		if item.Cleanup != want.cleanup || !strings.Contains(item.KeptBecause, want.because) {
			t.Errorf("%s: cleanup = %q because %q, want %q because %q", path, item.Cleanup, item.KeptBecause, want.cleanup, want.because)
		}
		if want.cleanup == CleanupWouldRemove && item.KeptBecause != "" {
			t.Errorf("%s would go yet is kept because %q", path, item.KeptBecause)
		}
	}
	if _, listed := got[filepath.Join(filepath.Dir(f.data), "daemon.log")]; listed {
		t.Error("daemon.log next to the data dir was listed; the desktop does not write it")
	}
	if item := got[oldLog]; item.Bytes != daemonLogListBytes {
		t.Fatalf("daemon.log = %+v", item)
	}
	if item := got[olderLog]; item.Bytes != daemonLogListBytes+5 || item.Kind != LeftoverDaemonLog || item.Cleanup != CleanupKept {
		t.Fatalf("daemon.log.1 = %+v", item)
	}
	if item := got[ended]; item.SessionID != "proj-1" || item.Bytes != 100 {
		t.Fatalf("scratch = %+v", item)
	}
	if !strings.Contains(strings.Join(report.Warnings, "\n"), "1 old Claude scratch folders belong to no session") {
		t.Fatalf("warnings = %v", report.Warnings)
	}
}
