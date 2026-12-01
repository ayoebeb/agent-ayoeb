//go:build !windows

package disk

import (
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

func listDir(path string) ([]dirEntry, error) {
	listed, err := os.ReadDir(path)
	entries := make([]dirEntry, 0, len(listed))
	for _, item := range listed {
		info, statErr := os.Lstat(filepath.Join(path, item.Name()))
		if errors.Is(statErr, fs.ErrNotExist) {
			continue // gone since the listing
		}
		if statErr != nil {
			err = statErr
			continue
		}
		entry := dirEntry{
			name:    item.Name(),
			dir:     info.IsDir(),
			link:    !info.IsDir() && !info.Mode().IsRegular(),
			size:    info.Size(),
			modTime: info.ModTime(),
		}
		if stat, ok := info.Sys().(*syscall.Stat_t); ok {
			entry.id = fileID{volume: uint64(stat.Dev), file: uint64(stat.Ino)} //nolint:unconvert // the field types differ per OS
		}
		entries = append(entries, entry)
	}
	return entries, err
}

// probeFile reports whether a file can be opened for reading.
func probeFile(path string) error {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if errors.Is(err, fs.ErrNotExist) {
		return nil // gone since the listing
	}
	if err != nil {
		return err
	}
	return file.Close()
}

// volumeUsage converts fields whose types differ per OS; disk sizes fit int64.
//
//nolint:gosec,unconvert // see above
func volumeUsage(path string) (Volume, error) {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(path, &stat); err != nil {
		return Volume{}, err
	}
	block := int64(stat.Bsize)
	return Volume{TotalBytes: int64(stat.Blocks) * block, FreeBytes: int64(stat.Bavail) * block}, nil
}

// lowerCommandPriority does nothing here: a child inherits the calling thread's
// priority.
func lowerCommandPriority(*exec.Cmd) {}
