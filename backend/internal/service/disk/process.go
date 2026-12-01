package disk

import (
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
)

// runningProcess is what is needed to tell whether a process uses a directory.
type runningProcess struct {
	pid         int
	name        string
	exe         string
	cwd         string
	commandLine string
}

// pathKey is path in the form two spellings of it can be compared: forward
// slashes, no trailing slash, lower case where the filesystem ignores case.
func pathKey(path string) string {
	if path == "" {
		return ""
	}
	key := strings.TrimSuffix(filepath.ToSlash(filepath.Clean(path)), "/")
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		key = strings.ToLower(key)
	}
	return key
}

// within reports whether key is root or lies inside it.
func within(key, root string) bool {
	return root != "" && (key == root || strings.HasPrefix(key, root+"/"))
}

// uses reports whether the process runs from root or names it. A name must end
// at a path boundary, so `…/proj-3` is not found in `…/proj-34`.
func (p runningProcess) uses(root string) bool {
	if within(pathKey(p.cwd), root) || within(pathKey(p.exe), root) {
		return true
	}
	line := strings.ReplaceAll(p.commandLine, `\`, "/")
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		line = strings.ToLower(line)
	}
	for {
		at := strings.Index(line, root)
		if at < 0 {
			return false
		}
		line = line[at+len(root):]
		if line == "" || strings.IndexByte("/\"' ;,)", line[0]) >= 0 {
			return true
		}
	}
}

// processesUsing names the processes that use root, as "name (pid)".
func processesUsing(processes []runningProcess, root string, self int) []string {
	found := []string{}
	for _, p := range processes {
		if p.pid != self && p.uses(root) {
			found = append(found, p.name+" ("+strconv.Itoa(p.pid)+")")
		}
	}
	slices.Sort(found)
	return found
}
