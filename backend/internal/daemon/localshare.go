package daemon

import (
	"log/slog"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/localshare"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

// viteDevPort is the renderer dev server of a development build of Ayo.
const viteDevPort = 5173

// newLocalShares builds the manager behind the phone's localhost links. It
// refuses Ayo's own ports: the daemon, the phone listener (bound and default)
// and, in a development build, the renderer dev server. A production build has
// no dev server, so a person's own Vite app on 5173 stays shareable there.
func newLocalShares(cfg config.Config, bs *controllers.BridgeService, buildVersion string, log *slog.Logger) *localshare.Manager {
	dev := buildVersion == "dev"
	return localshare.New(localshare.Config{
		StatePath: filepath.Join(cfg.DataDir, "localshare", "shares.json"),
		Refused: func() []int {
			ports := []int{cfg.Port, config.DefaultPort, mobilebridge.DefaultPort}
			if bs != nil && bs.LAN != nil {
				ports = append(ports, bs.LAN.BoundPort())
			}
			if dev {
				ports = append(ports, viteDevPort)
			}
			return ports
		},
		// The desktop's preview proxies listen in 41000-48999 (listenOnStablePort
		// in frontend/src/main/agent-viewer.ts).
		RefusedRanges: [][2]int{{41000, 48999}},
		Log:           log,
	})
}
