package browserchrome

import (
	"os"
	"path/filepath"
	"slices"
)

// Browser ids AO can register its native host with.
const (
	BrowserChrome = "chrome"
	BrowserBrave  = "brave"
)

// Browser is one Chromium browser AO can register its native host with.
type Browser struct {
	// ID is the stable id the CLI, the API and the extension use.
	ID string
	// Name is the user-facing name, for example "Brave".
	Name string
	// ExtensionsPage is where a person loads the unpacked extension.
	ExtensionsPage string
	// Channels are the browser's release channels on this platform.
	Channels []Channel
}

// Channel is one release channel of a browser.
type Channel struct {
	// UserDataDir is the channel's per-user directory; it tells whether the
	// channel is in use.
	UserDataDir string
	// Marker, when set, is a file that must exist in UserDataDir to count. It is
	// needed where another browser writes into this directory.
	Marker string
	// RegistryKey is the HKCU key the channel reads native hosts from. Windows
	// only; HostsDir is empty then.
	RegistryKey string
	// HostsDir is the NativeMessagingHosts directory the channel reads on macOS
	// and Linux.
	HostsDir string
}

// browserSpec is one row of the browser table. Directories are relative to
// %LOCALAPPDATA% (Windows), ~/Library/Application Support (macOS) and
// ~/.config (Linux), one per release channel, stable first.
//
// Where a browser looks for native hosts is not always its own directory:
//   - Brave on Windows has no key of its own: it reads Google Chrome's (after
//     Chromium's), per Chromium's launch_context_win.cc.
//   - Brave on macOS reads Google Chrome's NativeMessagingHosts directory
//     (brave-core app/brave_main_delegate.cc); on Linux it reads its own.
type browserSpec struct {
	id, name, extensionsPage string
	registryKey              string
	windows, mac, linux      []string
	// macHostsDir, when set, is read by every macOS channel instead of the
	// channel's own directory.
	macHostsDir string
	// macMarker marks the stable macOS channel as really installed.
	macMarker string
}

const chromeRegistryKey = `Software\Google\Chrome\NativeMessagingHosts`

// browserTable is every browser AO supports. Chrome stays first: it is the
// fallback when nothing is detected.
var browserTable = []browserSpec{
	{
		id: BrowserChrome, name: "Google Chrome", extensionsPage: "chrome://extensions",
		registryKey: chromeRegistryKey,
		windows: []string{
			"Google/Chrome/User Data", "Google/Chrome Beta/User Data", "Google/Chrome Dev/User Data",
			"Google/Chrome SxS/User Data", "Google/Chrome for Testing/User Data",
		},
		mac: []string{
			"Google/Chrome", "Google/Chrome Beta", "Google/Chrome Dev",
			"Google/Chrome Canary", "Google/Chrome for Testing",
		},
		// Brave creates Google/Chrome/NativeMessagingHosts on a Mac without Chrome.
		macMarker: "Local State",
		linux:     []string{"google-chrome", "google-chrome-beta", "google-chrome-unstable", "google-chrome-for-testing"},
	},
	{
		id: BrowserBrave, name: "Brave", extensionsPage: "brave://extensions",
		registryKey: chromeRegistryKey,
		windows: []string{
			"BraveSoftware/Brave-Browser/User Data", "BraveSoftware/Brave-Browser-Beta/User Data",
			"BraveSoftware/Brave-Browser-Nightly/User Data",
		},
		mac: []string{
			"BraveSoftware/Brave-Browser", "BraveSoftware/Brave-Browser-Beta", "BraveSoftware/Brave-Browser-Nightly",
		},
		macHostsDir: "Google/Chrome/NativeMessagingHosts",
		linux: []string{
			"BraveSoftware/Brave-Browser", "BraveSoftware/Brave-Browser-Beta", "BraveSoftware/Brave-Browser-Nightly",
		},
	},
}

// KnownBrowser reports whether id names a supported browser.
func KnownBrowser(id string) bool {
	return slices.ContainsFunc(browserTable, func(spec browserSpec) bool { return spec.id == id })
}

// browsersFor resolves the table for one platform.
func browsersFor(goos, home, localAppData string) []Browser {
	out := make([]Browser, 0, len(browserTable))
	for _, spec := range browserTable {
		browser := Browser{ID: spec.id, Name: spec.name, ExtensionsPage: spec.extensionsPage}
		under := func(base, rel string) string { return filepath.Join(base, filepath.FromSlash(rel)) }
		switch goos {
		case "windows":
			if localAppData == "" {
				localAppData = filepath.Join(home, "AppData", "Local")
			}
			for _, dir := range spec.windows {
				browser.Channels = append(browser.Channels, Channel{UserDataDir: under(localAppData, dir), RegistryKey: spec.registryKey})
			}
		case "darwin":
			base := filepath.Join(home, "Library", "Application Support")
			for index, dir := range spec.mac {
				channel := Channel{UserDataDir: under(base, dir), HostsDir: filepath.Join(under(base, dir), "NativeMessagingHosts")}
				if spec.macHostsDir != "" {
					channel.HostsDir = under(base, spec.macHostsDir)
				}
				if index == 0 {
					channel.Marker = spec.macMarker
				}
				browser.Channels = append(browser.Channels, channel)
			}
		default:
			base := filepath.Join(home, ".config")
			for _, dir := range spec.linux {
				browser.Channels = append(browser.Channels, Channel{UserDataDir: under(base, dir), HostsDir: filepath.Join(under(base, dir), "NativeMessagingHosts")})
			}
		}
		out = append(out, browser)
	}
	return out
}

func (c Channel) installed() bool {
	if c.Marker != "" {
		_, err := os.Stat(filepath.Join(c.UserDataDir, c.Marker))
		return err == nil
	}
	return dirExists(c.UserDataDir)
}

func (b Browser) installed() bool {
	return slices.ContainsFunc(b.Channels, Channel.installed)
}

// location is one place a browser looks for AO's host: a registry key
// (including the host name) or a manifest file.
type location struct {
	registryKey string
	manifest    string
}

func (l location) String() string {
	if l.registryKey != "" {
		return `HKCU\` + l.registryKey
	}
	return l.manifest
}

func (c Channel) location() location {
	if c.RegistryKey != "" {
		return location{registryKey: c.RegistryKey + `\` + HostName}
	}
	return location{manifest: filepath.Join(c.HostsDir, HostName+".json")}
}

// locations is every distinct place this browser looks for AO's host.
func (b Browser) locations() []location {
	return distinctLocations(b.Channels)
}

// writableLocations is where registering this browser writes. A registry key
// is harmless without the browser; a manifest file is written only for a
// channel in use, so AO never creates an unused browser's directory.
func (b Browser) writableLocations() []location {
	var channels []Channel
	for _, channel := range b.Channels {
		if channel.RegistryKey != "" || channel.installed() {
			channels = append(channels, channel)
		}
	}
	return distinctLocations(channels)
}

func distinctLocations(channels []Channel) []location {
	var out []location
	for _, channel := range channels {
		if l := channel.location(); !slices.Contains(out, l) {
			out = append(out, l)
		}
	}
	return out
}
