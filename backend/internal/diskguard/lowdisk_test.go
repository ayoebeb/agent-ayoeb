package diskguard

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestLowDiskCheck(t *testing.T) {
	for _, tc := range []struct {
		name    string
		minGB   int
		free    uint64
		freeErr error
		refused bool
	}{
		{name: "under the minimum", minGB: 15, free: 14 * uint64(gib), refused: true},
		{name: "exactly the minimum", minGB: 15, free: 15 * uint64(gib)},
		{name: "off", minGB: 0, free: 0},
		{name: "unreadable volume does not block", minGB: 15, freeErr: errors.New("denied")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var notified []string
			root := t.TempDir()
			var asked string
			guard := &LowDisk{
				Path:      filepath.Join(root, "worktrees", "not-yet"),
				MinFreeGB: func(context.Context) (int, error) { return tc.minGB, nil },
				Free: func(path string) (uint64, error) {
					asked = path
					return tc.free, tc.freeErr
				},
				Notify: func(_ context.Context, project domain.ProjectID, detail string) {
					notified = append(notified, string(project)+": "+detail)
				},
			}
			err := guard.Check(context.Background(), "proj")
			if got := errors.Is(err, ports.ErrLowDiskSpace); got != tc.refused {
				t.Fatalf("refused = %v (err = %v), want %v", got, err, tc.refused)
			}
			if tc.refused {
				if len(notified) != 1 || !strings.Contains(err.Error(), "14.0 GB is free") || !strings.Contains(err.Error(), "15 GB") {
					t.Fatalf("notified = %v, err = %v", notified, err)
				}
			} else if len(notified) != 0 {
				t.Fatalf("notified = %v", notified)
			}
			if tc.minGB > 0 && asked != root {
				t.Fatalf("asked about %q, want the existing ancestor %q", asked, root)
			}
		})
	}
}

func TestFreeBytesReadsTheRealVolume(t *testing.T) {
	free, err := freeBytes(t.TempDir())
	if err != nil || free == 0 {
		t.Fatalf("free = %d, err = %v", free, err)
	}
}

// The guard only warns and pauses new worktrees: it never removes anything,
// says why, and the minimum is the user's to lower or switch off.
func TestLowDiskGuardOnlyRefusesAndNeverRemoves(t *testing.T) {
	root := t.TempDir()
	keep := filepath.Join(root, "worktrees", "old", "work.txt")
	writeFile(t, keep, 5)
	minGB := 15
	guard := &LowDisk{
		Path:      filepath.Join(root, "worktrees"),
		MinFreeGB: func(context.Context) (int, error) { return minGB, nil },
		Free:      func(string) (uint64, error) { return 2 * uint64(gib), nil },
	}
	err := guard.Check(context.Background(), "proj")
	var low *ports.LowDiskError
	if !errors.As(err, &low) || !strings.Contains(low.Detail, "2.0 GB is free") || !strings.Contains(low.Detail, "Settings") {
		t.Fatalf("err = %v, want a refusal that says why and where to change it", err)
	}
	assertThere(t, keep)

	// Override: lowering the minimum below the free space, or off, lets work go on.
	for _, override := range []int{1, 0} {
		minGB = override
		if err := guard.Check(context.Background(), "proj"); err != nil {
			t.Fatalf("minimum %d GB still refuses: %v", override, err)
		}
	}
	assertThere(t, keep)
}
