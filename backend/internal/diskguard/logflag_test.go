package diskguard

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLogRotationFlagFollowsTheSetting(t *testing.T) {
	home := t.TempDir()
	dataDir := filepath.Join(home, "data")
	flag := filepath.Join(home, "daemon-log-rotation")
	if got := LogRotationFlagPath(dataDir + string(filepath.Separator)); got != flag {
		t.Fatalf("flag path = %q, want %q", got, flag)
	}
	// Off: no file, which the desktop app reads as off.
	WriteLogRotationFlag(dataDir, false, nil)
	assertMissing(t, flag)

	WriteLogRotationFlag(dataDir, true, nil)
	if raw, err := os.ReadFile(flag); err != nil || string(raw) != "on\n" {
		t.Fatalf("flag = %q, err = %v", raw, err)
	}
	assertMissing(t, flag+".tmp")

	WriteLogRotationFlag(dataDir, false, nil)
	assertMissing(t, flag)
}

func TestLogRotationFlagIsNotWrittenOverAFolder(t *testing.T) {
	home := t.TempDir()
	flag := filepath.Join(home, "daemon-log-rotation")
	if err := os.Mkdir(flag, 0o700); err != nil {
		t.Fatal(err)
	}
	WriteLogRotationFlag(filepath.Join(home, "data"), true, nil)
	if info, err := os.Lstat(flag); err != nil || !info.IsDir() {
		t.Fatalf("the folder was replaced: %v", err)
	}
}
