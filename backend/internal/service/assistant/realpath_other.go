//go:build !windows

package assistant

import "path/filepath"

// realPath returns the path the operating system really reaches.
func realPath(path string) (string, error) {
	return filepath.EvalSymlinks(filepath.Clean(path))
}
