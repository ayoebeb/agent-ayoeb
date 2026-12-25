// A stand-in for the `aider` command, for the installer end-to-end test only.
//
// The daemon has no test agent in a shipped build, so the test puts this program on PATH as
// aider.exe (with an invented API key so the daemon counts aider as signed in). It ignores
// every argument, prints a line, and stays alive for the number of seconds written in
// %USERPROFILE%\.e2e-stub-seconds (default 5): short for the invented sessions, long for the
// session that has to survive closing the window and the update.
//
// Built on the runner with: go build -o <dir>\aider.exe stub-agent.go
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func main() {
	seconds := 5
	if home, err := os.UserHomeDir(); err == nil {
		if data, err := os.ReadFile(filepath.Join(home, ".e2e-stub-seconds")); err == nil {
			if n, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && n > 0 {
				seconds = n
			}
		}
	}
	fmt.Printf("stub agent: staying alive for %d seconds (pid %d)\n", seconds, os.Getpid())
	time.Sleep(time.Duration(seconds) * time.Second)
}
