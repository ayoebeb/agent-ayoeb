package config

import (
	"path/filepath"
	"testing"
)

// The managed Go build cache is only ever what AO_GOCACHE names: a data
// directory override never implies one.
func TestManagedGoCacheComesOnlyFromItsOwnSetting(t *testing.T) {
	root := t.TempDir()
	t.Setenv("AO_DATA_DIR", filepath.Join(root, "data"))
	t.Setenv("AO_RUN_FILE", filepath.Join(root, "running.json"))
	named := filepath.Join(root, "tools", "gocache")
	for value, want := range map[string]string{
		"":              "",
		"tools/gocache": "",
		named:           named,
	} {
		t.Setenv("AO_GOCACHE", value)
		cfg, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if cfg.ManagedGoCache != want {
			t.Errorf("AO_GOCACHE=%q: ManagedGoCache = %q, want %q", value, cfg.ManagedGoCache, want)
		}
	}
}
