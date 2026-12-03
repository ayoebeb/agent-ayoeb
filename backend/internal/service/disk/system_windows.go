//go:build windows

package disk

import (
	"context"
	"encoding/binary"
	"errors"
	"os/exec"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

// longPath lets the raw Win32 calls reach paths past 260 characters.
func longPath(path string) string {
	switch {
	case strings.HasPrefix(path, `\\?\`):
		return path
	case strings.HasPrefix(path, `\\`):
		return `\\?\UNC\` + path[2:]
	}
	return `\\?\` + path
}

func openPath(path string, access, flags uint32) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(longPath(path))
	if err != nil {
		return windows.InvalidHandle, err
	}
	return windows.CreateFile(name, access,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING, flags|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
}

// Offsets in FILE_ID_BOTH_DIR_INFO.
const (
	infoLastWrite  = 24
	infoSize       = 40
	infoAttributes = 56
	infoNameLength = 60
	infoFileID     = 96
	infoName       = 104
)

// listDir reads names, sizes and file ids from the directory itself, so no file
// has to be opened to measure it.
func listDir(path string) ([]dirEntry, error) {
	handle, err := openPath(path, windows.FILE_LIST_DIRECTORY, windows.FILE_FLAG_BACKUP_SEMANTICS)
	if err != nil {
		return nil, err
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	var volume windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &volume); err != nil {
		return nil, err
	}
	var entries []dirEntry
	// The call wants an 8-byte aligned buffer.
	words := make([]uint64, 8*1024)
	buf := unsafe.Slice((*byte)(unsafe.Pointer(&words[0])), 8*len(words))
	class := uint32(windows.FileIdBothDirectoryRestartInfo)
	for {
		err := windows.GetFileInformationByHandleEx(handle, class, &buf[0], uint32(len(buf)))
		if errors.Is(err, windows.ERROR_NO_MORE_FILES) {
			return entries, nil
		}
		if err != nil {
			return entries, err
		}
		class = windows.FileIdBothDirectoryInfo
		for offset := 0; ; {
			record := buf[offset:]
			next := int(binary.LittleEndian.Uint32(record))
			nameBytes := int(binary.LittleEndian.Uint32(record[infoNameLength:]))
			units := make([]uint16, nameBytes/2)
			for i := range units {
				units[i] = binary.LittleEndian.Uint16(record[infoName+2*i:])
			}
			if name := string(utf16.Decode(units)); name != "." && name != ".." {
				attributes := binary.LittleEndian.Uint32(record[infoAttributes:])
				written := binary.LittleEndian.Uint64(record[infoLastWrite:])
				filetime := windows.Filetime{LowDateTime: uint32(written), HighDateTime: uint32(written >> 32)}
				entries = append(entries, dirEntry{
					name:    name,
					dir:     attributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0,
					link:    attributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0,
					size:    int64(binary.LittleEndian.Uint64(record[infoSize:])), //nolint:gosec // a file size fits int64
					modTime: time.Unix(0, filetime.Nanoseconds()),
					id: fileID{
						volume: uint64(volume.VolumeSerialNumber),
						file:   binary.LittleEndian.Uint64(record[infoFileID:]),
					},
				})
			}
			if next == 0 {
				break
			}
			offset += next
		}
	}
}

// probeFile reports whether a file can be opened for reading.
func probeFile(path string) error {
	handle, err := openPath(path, windows.GENERIC_READ, 0)
	if err != nil {
		if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
			return nil // gone since the listing
		}
		return err
	}
	return windows.CloseHandle(handle)
}

func volumeUsage(path string) (Volume, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return Volume{}, err
	}
	var available, total, free uint64
	if err := windows.GetDiskFreeSpaceEx(name, &available, &total, &free); err != nil {
		return Volume{}, err
	}
	return Volume{TotalBytes: int64(total), FreeBytes: int64(available)}, nil //nolint:gosec // disk sizes fit int64
}

var procSetThreadPriority = windows.NewLazySystemDLL("kernel32.dll").NewProc("SetThreadPriority")

// lowerThreadPriority puts the calling OS thread in background mode, which
// lowers its CPU, disk and memory priority. The caller keeps the goroutine
// locked to the thread, so the thread ends with it.
func lowerThreadPriority() {
	const threadModeBackgroundBegin = 0x00010000
	_, _, _ = procSetThreadPriority.Call(uintptr(windows.CurrentThread()), uintptr(threadModeBackgroundBegin))
}

// lowerCommandPriority starts a child at idle priority.
func lowerCommandPriority(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CreationFlags |= windows.IDLE_PRIORITY_CLASS
}

// listProcesses reads every process's program, working directory and command
// line. A process this user cannot open is listed by name only.
func listProcesses(ctx context.Context) ([]runningProcess, error) {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, err
	}
	defer func() { _ = windows.CloseHandle(snapshot) }()

	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	var processes []runningProcess
	for err := windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		process := runningProcess{pid: int(entry.ProcessID), name: windows.UTF16ToString(entry.ExeFile[:])}
		// The paths stay empty when they cannot be read: such a process uses no
		// directory here, but its name still counts (a Go build, say).
		readProcessPaths(entry.ProcessID, &process)
		processes = append(processes, process)
	}
	return processes, nil
}

func readProcessPaths(pid uint32, out *runningProcess) {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_VM_READ, false, pid)
	if err != nil {
		return
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	var basic windows.PROCESS_BASIC_INFORMATION
	var length uint32
	if windows.NtQueryInformationProcess(handle, windows.ProcessBasicInformation,
		unsafe.Pointer(&basic), uint32(unsafe.Sizeof(basic)), &length) != nil || basic.PebBaseAddress == nil {
		return
	}
	read := func(address uintptr, into unsafe.Pointer, size uintptr) bool {
		var n uintptr
		return windows.ReadProcessMemory(handle, address, (*byte)(into), size, &n) == nil && n == size
	}
	var peb windows.PEB
	if !read(uintptr(unsafe.Pointer(basic.PebBaseAddress)), unsafe.Pointer(&peb), unsafe.Sizeof(peb)) {
		return
	}
	var params windows.RTL_USER_PROCESS_PARAMETERS
	if !read(uintptr(unsafe.Pointer(peb.ProcessParameters)), unsafe.Pointer(&params), unsafe.Sizeof(params)) {
		return
	}
	text := func(s windows.NTUnicodeString) string {
		if s.Length == 0 || s.Buffer == nil {
			return ""
		}
		units := make([]uint16, s.Length/2)
		if !read(uintptr(unsafe.Pointer(s.Buffer)), unsafe.Pointer(&units[0]), uintptr(len(units))*2) {
			return ""
		}
		return string(utf16.Decode(units))
	}
	out.exe = text(params.ImagePathName)
	out.cwd = text(params.CurrentDirectory.DosPath)
	out.commandLine = text(params.CommandLine)
}
