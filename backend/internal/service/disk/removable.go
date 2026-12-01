package disk

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// RemovalBlock says why a folder must not be removed, "" when nothing stops it.
// It judges with the same reading of a tree as the report: links and junctions
// are never followed, a git checkout or a settings file a checkout cannot give
// back keeps the folder, and so does anything it could not establish (a folder or
// file that cannot be listed or opened for reading, a check cut short). A failed
// check always answers "keep", never "remove".
func RemovalBlock(ctx context.Context, root string) string {
	info, err := os.Lstat(root)
	switch {
	case err != nil:
		return "it could not be read: " + err.Error()
	case info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0:
		return "it is a link or junction"
	case !info.IsDir():
		return "it is not a folder"
	}
	stack := []string{root}
	for len(stack) > 0 {
		if err := ctx.Err(); err != nil {
			return "the check was interrupted"
		}
		current := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		entries, err := listDir(current)
		if err != nil {
			return fmt.Sprintf("%s could not be fully read: %v", current, err)
		}
		for _, entry := range entries {
			full := filepath.Join(current, entry.name)
			switch {
			case strings.EqualFold(entry.name, ".git"):
				return "it holds a git checkout (" + full + ")"
			case entry.link:
				return "it holds a link or junction (" + full + ")"
			case entry.dir:
				stack = append(stack, full)
			case isLocalFile(entry.name):
				return "it holds a .env, local settings or database file (" + full + ")"
			default:
				if err := probeFile(full); err != nil {
					return fmt.Sprintf("%s could not be opened for reading (locked or forbidden): %v", full, err)
				}
			}
		}
	}
	return ""
}
