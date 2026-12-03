package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserchrome"
)

type browserChromeBrowserDTO struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	ExtensionsPage string `json:"extensionsPage"`
	Installed      bool   `json:"installed"`
	Registered     bool   `json:"registered"`
	Connected      bool   `json:"connected"`
	Location       string `json:"location"`
}

type browserChromeStatusDTO struct {
	Enabled          bool                      `json:"enabled"`
	Connected        bool                      `json:"connected"`
	ExtensionID      string                    `json:"extensionId"`
	ExtensionPath    string                    `json:"extensionPath"`
	ExtensionBundled bool                      `json:"extensionBundled"`
	ExtensionVersion string                    `json:"extensionVersion,omitempty"`
	ClientVersion    string                    `json:"clientVersion,omitempty"`
	HostPath         string                    `json:"hostPath"`
	Browsers         []browserChromeBrowserDTO `json:"browsers"`
}

// browserNames are the user-facing names of the browser ids.
var browserNames = map[string]string{
	browserchrome.BrowserChrome: "Google Chrome",
	browserchrome.BrowserBrave:  "Brave",
}

// newBrowserTargetCommand switches the current session between AO's Browser
// panel and the user's own browser.
func newBrowserTargetCommand(ctx *commandContext, jsonOutput *bool) *cobra.Command {
	return &cobra.Command{
		Use:   "target [panel|chrome|brave]",
		Short: "Show or choose which browser this session drives: Orchestrator's Browser panel or your own",
		Long: "Without an argument, print this session's browser target.\n\n" +
			"panel   Orchestrator's Browser panel (the default).\n" +
			"chrome  Your own browser (Google Chrome or Brave) through the Ayo Browser\n" +
			"        Bridge extension: whichever one has the extension connected.\n" +
			"brave   The same, and says so when the connected browser is not Brave.\n\n" +
			"The first command asks you in the browser to allow this session; the\n" +
			"session then works only in its own Ayo tab group.",
		Args: atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			actionArgs := map[string]any{}
			requested := ""
			if len(args) == 1 {
				actionArgs["target"] = args[0]
				requested = strings.ToLower(strings.TrimSpace(args[0]))
			}
			resp, err := ctx.browserAction(cmd.Context(), "target", actionArgs)
			if err != nil {
				return err
			}
			if *jsonOutput {
				return writeJSON(cmd.OutOrStdout(), resp)
			}
			target, _ := resp.Result["target"].(string)
			connected, _ := resp.Result["connected"].(bool)
			browser, _ := resp.Result["browser"].(string)
			return writeBrowserTarget(cmd.OutOrStdout(), requested, target, browser, connected)
		},
	}
}

func writeBrowserTarget(out io.Writer, requested, target, browser string, connected bool) error {
	var b strings.Builder
	state := "not connected"
	if connected {
		state = "connected"
		if name := browserNames[browser]; target == "chrome" && name != "" {
			state += " (" + name + ")"
		}
	}
	label := "Orchestrator Browser panel"
	if target == "chrome" {
		label = "your own browser (Ayo Browser Bridge)"
	}
	fmt.Fprintf(&b, "Browser target: %s, %s\n", label, state)
	switch {
	case target != "chrome":
	case !connected:
		b.WriteString("No browser is connected. Ask the user to run `ao browser chrome setup` and load the extension.\n")
	case requested == browserchrome.BrowserBrave && browser != "" && browser != requested:
		fmt.Fprintf(&b, "The connected browser is %s, not Brave. Ask the user to turn the Ayo extension off there; only one browser connects at a time.\n", browserNames[browser])
	}
	_, err := io.WriteString(out, b.String())
	return err
}

// newBrowserChromeCommand manages Chrome mode for this machine.
func newBrowserChromeCommand(ctx *commandContext, jsonOutput *bool) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "chrome",
		Short: "Set up, inspect, or remove Chrome mode (agents in your own Chrome or Brave)",
		Args:  noArgs,
	}
	var browsers []string
	run := func(method string) func(*cobra.Command, []string) error {
		return func(cmd *cobra.Command, _ []string) error {
			paths := []string{"/api/v1/browser/chrome"}
			if method != http.MethodGet && len(browsers) > 0 {
				paths = paths[:0]
				for _, id := range browsers {
					id = strings.ToLower(strings.TrimSpace(id))
					// Checked up front, so a typo changes no browser at all.
					if !browserchrome.KnownBrowser(id) {
						return usageError{browserchrome.ErrUnknownBrowser}
					}
					paths = append(paths, "/api/v1/browser/chrome?browser="+id)
				}
			}
			var status browserChromeStatusDTO
			for _, path := range paths {
				if err := ctx.doJSONPathWithHeaders(cmd.Context(), method, path, nil, &status, nil); err != nil {
					return err
				}
			}
			if *jsonOutput {
				return writeJSON(cmd.OutOrStdout(), status)
			}
			return writeBrowserChromeStatus(cmd.OutOrStdout(), status, method)
		}
	}
	cmd.AddCommand(&cobra.Command{
		Use:   "status",
		Short: "Show which browsers are set up and whether the extension is connected",
		Args:  noArgs,
		RunE:  run(http.MethodGet),
	})
	setup := &cobra.Command{
		Use:   "setup",
		Short: "Install the Ayo Browser Bridge extension files and register Orchestrator with your browser",
		Long: "Installs the unpacked Ayo Browser Bridge extension under the\n" +
			"Orchestrator data directory and registers Orchestrator's native messaging host\n" +
			"with every supported browser in use (Google Chrome, Brave), or only those named\n" +
			"with --browser. This writes one small manifest file in the browser's\n" +
			"NativeMessagingHosts directory (on Windows, a registry value). Then load the\n" +
			"extension on the browser's extensions page.",
		Args: noArgs,
		RunE: run(http.MethodPost),
	}
	remove := &cobra.Command{
		Use:   "remove",
		Short: "Unregister Orchestrator from your browsers; with none left, delete the installed extension files",
		Args:  noArgs,
		RunE:  run(http.MethodDelete),
	}
	for _, sub := range []*cobra.Command{setup, remove} {
		sub.Flags().StringSliceVar(&browsers, "browser", nil, "chrome or brave (repeatable; default: all)")
		cmd.AddCommand(sub)
	}
	return cmd
}

func writeBrowserChromeStatus(out io.Writer, status browserChromeStatusDTO, method string) error {
	var b strings.Builder
	switch {
	case method == http.MethodDelete && !status.Enabled:
		b.WriteString("Chrome mode removed. Also remove \"Ayo Browser Bridge\" on the browser's extensions page.\n")
	case method == http.MethodDelete:
		b.WriteString("Browser removed. Also remove \"Ayo Browser Bridge\" on its extensions page.\n")
	case status.Enabled:
		b.WriteString("Chrome mode: set up\n")
	default:
		b.WriteString("Chrome mode: not set up (run `ao browser chrome setup`)\n")
	}
	if status.Connected {
		fmt.Fprintf(&b, "Extension: connected (version %s)\n", status.ClientVersion)
	} else if status.Enabled {
		b.WriteString("Extension: not connected\n")
	}
	var pages []string
	for _, browser := range status.Browsers {
		state := "not found"
		switch {
		case browser.Connected:
			state = "registered, connected"
		case browser.Registered:
			state = "registered"
			pages = append(pages, browser.ExtensionsPage+" ("+browser.Name+")")
		case browser.Installed:
			state = "not registered"
		}
		fmt.Fprintf(&b, "  %s: %s\n", browser.Name, state)
	}
	if method != http.MethodDelete && status.Enabled {
		if !status.ExtensionBundled {
			b.WriteString("The extension bundle is missing from this Orchestrator build.\n")
		} else if !status.Connected && len(pages) > 0 {
			fmt.Fprintf(&b, "\nTo finish in your browser:\n"+
				"  1. Open %s and turn on Developer mode.\n"+
				"  2. Click \"Load unpacked\" and choose:\n     %s\n"+
				"  3. Check the extension ID is %s.\n", strings.Join(pages, " or "), status.ExtensionPath, status.ExtensionID)
		}
	}
	_, err := io.WriteString(out, b.String())
	return err
}

// newBrowserHostCommand is the Chrome native messaging host. Chrome starts it
// through the wrapper written by `ao browser chrome setup` and talks to it on
// stdin/stdout; it is not meant to be run by hand.
func newBrowserHostCommand() *cobra.Command {
	var endpoint string
	cmd := &cobra.Command{
		Use:    "browser-host",
		Short:  "Chrome native messaging host for the Ayo Browser Bridge (internal)",
		Hidden: true,
		// Chrome appends the caller origin (and --parent-window on Windows).
		Args:               cobra.ArbitraryArgs,
		FParseErrWhitelist: cobra.FParseErrWhitelist{UnknownFlags: true},
		RunE: func(cmd *cobra.Command, _ []string) error {
			if endpoint == "" {
				return usageError{errors.New("--endpoint is required")}
			}
			ctx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM)
			defer stop()
			err := browserchrome.RunHost(ctx, os.Stdin, os.Stdout, browserchrome.HostOptions{
				EndpointPath: endpoint,
				Dial:         browserchrome.DialRuntime,
			})
			if err != nil && !errors.Is(err, context.Canceled) {
				// Chrome shows the host's stderr in its own log only.
				fmt.Fprintln(os.Stderr, "ao browser-host:", err)
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&endpoint, "endpoint", "", "path to the daemon endpoint file")
	return cmd
}
