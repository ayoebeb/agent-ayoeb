package cli

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/service/disk"
)

// `ao disk --temp` lists what is old and why, and says it removes nothing.
func TestWriteDiskLeftovers(t *testing.T) {
	changed := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)
	var out bytes.Buffer
	err := writeDiskLeftovers(&out, disk.Report{
		GeneratedAt: changed,
		Leftovers: []disk.Leftover{{
			Kind: disk.LeftoverCloneOrCache, Path: "/tmp/ao-go", Bytes: 1_670_000_000, LastChanged: &changed,
			Reason: "clone or cache an agent made", Cleanup: disk.CleanupKept, KeptBecause: "an agent made it",
		}, {
			Kind: disk.LeftoverSessionTemp, Path: "/data/temp/proj-1", Bytes: 5_000_000, LastChanged: &changed,
			Reason: "temp folder of an ended session", Cleanup: disk.CleanupWouldRemove,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Nothing is removed", "CLEANUP", "/tmp/ao-go", "1.67 GB", "kept: an agent made it",
		"/data/temp/proj-1", "would remove", "clone or cache an agent made", "2 candidates"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("output lacks %q:\n%s", want, out.String())
		}
	}
}
