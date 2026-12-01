//go:build linux

package disk

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// lowerThreadPriority gives the calling OS thread the lowest CPU priority and
// the idle disk class. The caller keeps the goroutine locked to the thread.
func lowerThreadPriority() {
	const (
		ioprioWhoProcess = 1
		ioprioClassIdle  = 3
		ioprioClassShift = 13
	)
	tid := unix.Gettid()
	_ = unix.Setpriority(unix.PRIO_PROCESS, tid, 19)
	_, _, _ = unix.Syscall(unix.SYS_IOPRIO_SET, ioprioWhoProcess, uintptr(tid), ioprioClassIdle<<ioprioClassShift)
}

// listProcesses reads every process this user can see in /proc.
func listProcesses(ctx context.Context) ([]runningProcess, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var processes []runningProcess
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		dir := filepath.Join("/proc", entry.Name())
		cwd, err := os.Readlink(filepath.Join(dir, "cwd"))
		if err != nil {
			continue // another user's process, or gone
		}
		exe, _ := os.Readlink(filepath.Join(dir, "exe"))
		raw, _ := os.ReadFile(filepath.Join(dir, "cmdline"))
		processes = append(processes, runningProcess{
			pid: pid, name: filepath.Base(exe), exe: exe, cwd: cwd,
			commandLine: strings.ReplaceAll(string(raw), "\x00", " "),
		})
	}
	return processes, nil
}
