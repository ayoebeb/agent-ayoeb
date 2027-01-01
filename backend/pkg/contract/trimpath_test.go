package contract_test

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Local checks build with -trimpath so the Go build cache is shared between
// worktree folders (see "Go build cache across worktrees" in AGENTS.md). Under
// -trimpath runtime.Caller returns a module path, not a file on disk, so a test
// that finds fixtures through it passes only without the flag. Use os.Getwd:
// go test runs in the package directory.
func TestTestsDoNotLocateFilesThroughRuntimeCaller(t *testing.T) {
	backendRoot := filepath.Join(scmRepoRoot(t), "backend")
	needle := "runtime." + "Caller("
	var offenders []string
	err := filepath.WalkDir(backendRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, "_test.go") {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if strings.Contains(string(data), needle) {
			offenders = append(offenders, strings.TrimPrefix(path, backendRoot+string(filepath.Separator)))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(offenders) > 0 {
		t.Fatalf("these tests call %s, which breaks under -trimpath; use os.Getwd instead: %v", needle, offenders)
	}
}
