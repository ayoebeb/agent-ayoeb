package cli

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/service/disk"
)

// The plan says it removed nothing, what would go, what stays and how to apply.
func TestWriteDiskCleanPlanAndResult(t *testing.T) {
	var out bytes.Buffer
	plan := disk.CleanPlan{
		ID: "abc123", ExpiresAt: time.Now().Add(time.Hour), FreesBytes: 4_600_000_000, LogPath: "/data/disk-cleanup.log",
		Items: []disk.CleanItem{{Kind: disk.CleanGoCache, Path: "/tools/gocache", Bytes: 4_600_000_000, Count: 18, Reason: "over the limit"}},
		Kept:  []disk.CleanKept{{Kind: disk.CleanGoCache, Path: "/other/gocache", Bytes: 5_000_000, Reason: "it is under the limit"}},
	}
	if err := writeDiskCleanPlan(&out, plan); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"nothing was removed", "4.60 GB", "/tools/gocache", "over the limit", "Kept:",
		"/other/gocache", "it is under the limit", "ao disk clean --apply abc123", "/data/disk-cleanup.log"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("plan lacks %q:\n%s", want, out.String())
		}
	}

	out.Reset()
	if err := writeDiskCleanPlan(&out, disk.CleanPlan{ID: "abc123"}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out.String(), "--apply") || !strings.Contains(out.String(), "remove nothing") {
		t.Errorf("an empty plan:\n%s", out.String())
	}

	out.Reset()
	err := writeDiskCleanResult(&out, disk.CleanResult{FreedBytes: 2_000_000, LogPath: "/data/disk-cleanup.log", Outcomes: []disk.CleanOutcome{
		{Kind: disk.CleanGoCache, Path: "/tools/gocache", Removed: true, Bytes: 2_000_000, Count: 3},
		{Kind: disk.CleanGoCache, Path: "/other/gocache", Skipped: "Go is running"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Freed about 2 MB", "removed", "skipped", "Go is running", "/data/disk-cleanup.log"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("result lacks %q:\n%s", want, out.String())
		}
	}
}

// The help says, before anyone applies, what the process check does not cover.
func TestDiskCleanHelpSaysTheGoCheckIsPeriodic(t *testing.T) {
	help := newDiskCleanCommand(&commandContext{}).Long
	for _, want := range []string{"every 2 seconds", "not continuously", "can fail once and then rebuild"} {
		if !strings.Contains(help, want) {
			t.Errorf("help lacks %q:\n%s", want, help)
		}
	}
}
