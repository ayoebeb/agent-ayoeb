//go:build !windows && !linux

package disk

import (
	"context"
	"strconv"
	"strings"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

func lowerThreadPriority() {}

// listProcesses asks lsof for every process's working directory.
func listProcesses(ctx context.Context) ([]runningProcess, error) {
	out, err := aoprocess.CommandContext(ctx, "lsof", "-w", "-d", "cwd", "-Fpcn").Output()
	// lsof exits non-zero when it skips something and still lists the rest.
	if err != nil && len(out) == 0 {
		return nil, err
	}
	var processes []runningProcess
	var current runningProcess
	for _, line := range strings.Split(string(out), "\n") {
		if line == "" {
			continue
		}
		switch line[0] {
		case 'p':
			pid, _ := strconv.Atoi(line[1:])
			current = runningProcess{pid: pid}
		case 'c':
			current.name = line[1:]
		case 'n':
			current.cwd = line[1:]
			processes = append(processes, current)
		}
	}
	return processes, nil
}
