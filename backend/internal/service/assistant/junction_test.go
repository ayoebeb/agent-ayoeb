package assistant

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

// makeLink makes a directory link (a junction on Windows, a symlink elsewhere).
func makeLink(t *testing.T, link, target string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		if out, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
			t.Skipf("no junction support here: %v %s", err, out)
		}
		return
	}
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("no symlink support here: %v", err)
	}
}

func TestAFileReachedThroughALinkOutsideIsRefusedAsOutsideNotAsMissing(t *testing.T) {
	base := t.TempDir()
	memory, secret := filepath.Join(base, "memory"), filepath.Join(base, "secret")
	for _, d := range []string{memory, secret} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(secret, "buiten.txt"), []byte("geheim"), 0o600); err != nil {
		t.Fatal(err)
	}
	makeLink(t, filepath.Join(memory, "link"), secret)
	_, err := readInside([]string{memory}, filepath.Join("link", "buiten.txt"))
	wantCode(t, err, "ASSISTANT_READ_OUTSIDE")
	// The same file that really does not exist is "missing", not "outside".
	_, err = readInside([]string{memory}, filepath.Join("link", "bestaat-niet.txt"))
	wantCode(t, err, "ASSISTANT_READ_OUTSIDE")
	_, err = readInside([]string{memory}, "nergens.txt")
	wantCode(t, err, "ASSISTANT_READ_MISSING")
}

func TestAMemoryFolderThatIsOrLiesBelowALinkCanBeRead(t *testing.T) {
	base := t.TempDir()
	resolved := filepath.Join(base, "echt")
	if err := os.MkdirAll(filepath.Join(resolved, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(resolved, "sub", "notitie.txt"), []byte("hallo"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "schijf")
	makeLink(t, link, resolved)
	for name, root := range map[string]string{"the folder is the link": link, "the folder lies below the link": filepath.Join(link, "sub")} {
		file := "notitie.txt"
		if name == "the folder is the link" {
			file = filepath.Join("sub", "notitie.txt")
		}
		got, err := readInside([]string{root}, file)
		if err != nil || got != "hallo" {
			t.Errorf("%s: %q, %v", name, got, err)
		}
		// An absolute path written through the link reads the same file.
		got, err = readInside([]string{root}, filepath.Join(root, file))
		if err != nil || got != "hallo" {
			t.Errorf("%s (absolute): %q, %v", name, got, err)
		}
	}
}

func TestPickingAMemoryFolderThatCannotBeReadIsRefusedInPlainDutch(t *testing.T) {
	fx := newFixture(t)
	ctx := context.Background()
	base := t.TempDir()
	file := filepath.Join(base, "bestand.txt")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	for name, tc := range map[string]struct{ folder, code string }{
		"a folder that is not there": {filepath.Join(base, "bestaat-niet"), "ASSISTANT_MEMORY_FOLDER_MISSING"},
		"a file":                     {file, "ASSISTANT_MEMORY_FOLDER_NOT_A_FOLDER"},
	} {
		folder := tc.folder
		_, err := fx.svc.Update(ctx, UpdateInput{MemoryFolder: &folder})
		if name == "a folder that is not there" || name == "a file" {
			wantCode(t, err, tc.code)
		}
	}
	// A folder below a link is accepted and stored as the owner typed it.
	resolved := filepath.Join(base, "echt")
	if err := os.MkdirAll(filepath.Join(resolved, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "schijf")
	makeLink(t, link, resolved)
	below := filepath.Join(link, "sub")
	if _, err := fx.svc.Update(ctx, UpdateInput{MemoryFolder: &below}); err != nil {
		t.Fatalf("a folder below a link must be accepted: %v", err)
	}
	// Clearing the folder is always allowed.
	none := ""
	if _, err := fx.svc.Update(ctx, UpdateInput{MemoryFolder: &none}); err != nil {
		t.Fatal(err)
	}
}
