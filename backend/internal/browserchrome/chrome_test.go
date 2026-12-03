package browserchrome

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestExtensionIDMatchesManifestKey(t *testing.T) {
	// Chrome's ID for ExtensionPublicKey, computed independently with
	// openssl + shasum when the key was generated.
	if ExtensionID != "eefgahhblbmjpccfcnpkhkadgcccnibg" {
		t.Fatalf("ExtensionID = %q", ExtensionID)
	}
	if AllowedOrigin() != "chrome-extension://eefgahhblbmjpccfcnpkhkadgcccnibg/" {
		t.Fatalf("AllowedOrigin = %q", AllowedOrigin())
	}
	if _, err := ExtensionIDFromKey("not base64!"); err == nil {
		t.Fatal("invalid key accepted")
	}
}

func TestEndpointRoundTripIsOwnerOnly(t *testing.T) {
	path := filepath.Join(t.TempDir(), "browser-chrome", "endpoint.json")
	want := Endpoint{Address: "/tmp/x.sock", Token: "secret", PID: 42, Protocol: 2}
	if err := WriteEndpoint(path, want); err != nil {
		t.Fatal(err)
	}
	got, err := ReadEndpoint(path)
	if err != nil || got != want {
		t.Fatalf("ReadEndpoint = %#v, %v", got, err)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("endpoint mode = %v", info.Mode().Perm())
		}
	}
	RemoveEndpoint(path, 7)
	if _, err := os.Stat(path); err != nil {
		t.Fatal("endpoint owned by another daemon was removed")
	}
	RemoveEndpoint(path, 42)
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("endpoint was not removed by its owner")
	}
	if err := os.WriteFile(path, []byte(`{"address":""}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadEndpoint(path); err == nil {
		t.Fatal("incomplete endpoint accepted")
	}
}

type fakeRegistry struct{ values map[string]string }

func (r *fakeRegistry) Register(key, path string) error { r.values[key] = path; return nil }
func (r *fakeRegistry) Unregister(key string) error     { delete(r.values, key); return nil }
func (r *fakeRegistry) Lookup(key string) (string, error) {
	if value, ok := r.values[key]; ok {
		return value, nil
	}
	return "", os.ErrNotExist
}

const chromeKey = chromeRegistryKey + `\` + HostName

func testInstaller(t *testing.T) (Installer, string, string) {
	t.Helper()
	root := t.TempDir()
	chromeDir := filepath.Join(root, "Chrome")
	if err := os.MkdirAll(chromeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(root, "bundle")
	if err := os.MkdirAll(filepath.Join(source, "pages"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "manifest.json"), []byte(`{"version":"1.4.0"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "pages", "consent.html"), []byte("<p>ok</p>"), 0o644); err != nil {
		t.Fatal(err)
	}
	executable := filepath.Join(root, "bin", "ao")
	if err := os.MkdirAll(filepath.Dir(executable), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(executable, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	channel := func(dir string) Channel {
		return Channel{UserDataDir: dir, HostsDir: filepath.Join(dir, "NativeMessagingHosts")}
	}
	return Installer{
		Paths:           NewPaths(filepath.Join(root, "data")),
		Executable:      executable,
		ExtensionSource: source,
		Browsers: []Browser{{ID: BrowserChrome, Name: "Google Chrome", Channels: []Channel{
			channel(chromeDir), channel(filepath.Join(root, "Chrome Beta")),
		}}},
	}, chromeDir, root
}

// platformInstaller uses the real browser table of one platform under a
// temporary home, with a fake registry, so no test touches this machine.
func platformInstaller(t *testing.T, goos string, installed ...string) (Installer, *fakeRegistry) {
	t.Helper()
	installer, _, root := testInstaller(t)
	home := filepath.Join(root, "home")
	installer.Browsers = browsersFor(goos, home, filepath.Join(home, "LocalAppData"))
	reg := &fakeRegistry{values: map[string]string{}}
	installer.registry = reg
	for _, id := range installed {
		browser, err := installer.browser(id)
		if err != nil {
			t.Fatal(err)
		}
		stable := browser.Channels[0]
		if err := os.MkdirAll(stable.UserDataDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stable.UserDataDir, "Local State"), []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return installer, reg
}

func registeredIDs(status Status) []string {
	ids := []string{}
	for _, browser := range status.Browsers {
		if browser.Registered {
			ids = append(ids, browser.ID)
		}
	}
	return ids
}

func TestBrowserTableLocations(t *testing.T) {
	home := filepath.Join("home", "u")
	local := filepath.Join(home, "AppData", "Local")
	support := filepath.Join(home, "Library", "Application Support")
	config := filepath.Join(home, ".config")
	manifest := HostName + ".json"
	registry := `HKCU\Software\Google\Chrome\NativeMessagingHosts\` + HostName
	// Where each browser really looks. Brave reads Chrome's registry key on
	// Windows and Chrome's directory on macOS, and its own directory on Linux.
	want := map[string]map[string]string{
		"windows": {BrowserChrome: registry, BrowserBrave: registry},
		"darwin": {
			BrowserChrome: filepath.Join(support, "Google", "Chrome", "NativeMessagingHosts", manifest),
			BrowserBrave:  filepath.Join(support, "Google", "Chrome", "NativeMessagingHosts", manifest),
		},
		"linux": {
			BrowserChrome: filepath.Join(config, "google-chrome", "NativeMessagingHosts", manifest),
			BrowserBrave:  filepath.Join(config, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts", manifest),
		},
	}
	pages := map[string]string{BrowserChrome: "chrome://extensions", BrowserBrave: "brave://extensions"}
	for goos, locations := range want {
		browsers := browsersFor(goos, home, local)
		if len(browsers) != len(locations) {
			t.Fatalf("%s: %d browsers", goos, len(browsers))
		}
		for _, browser := range browsers {
			if got := browser.locations()[0].String(); got != locations[browser.ID] {
				t.Errorf("%s %s location = %q, want %q", goos, browser.ID, got, locations[browser.ID])
			}
			if browser.ExtensionsPage != pages[browser.ID] || !KnownBrowser(browser.ID) {
				t.Errorf("%s %s = %#v", goos, browser.ID, browser)
			}
		}
	}
	brave := browsersFor("windows", home, "")[1]
	if got, want := brave.Channels[0].UserDataDir, filepath.Join(local, "BraveSoftware", "Brave-Browser", "User Data"); got != want {
		t.Errorf("Brave user data = %q, want %q", got, want)
	}
}

func TestSetupAndRemovePerBrowser(t *testing.T) {
	for _, goos := range []string{"windows", "darwin", "linux"} {
		for _, id := range []string{BrowserChrome, BrowserBrave} {
			t.Run(goos+"/"+id, func(t *testing.T) {
				installer, reg := platformInstaller(t, goos, id)
				status, err := installer.Setup()
				if err != nil {
					t.Fatal(err)
				}
				// Setup without a name picks exactly the browser in use.
				if got := registeredIDs(status); !slices.Equal(got, []string{id}) {
					t.Fatalf("registered = %v", got)
				}
				browser, _ := installer.browser(id)
				l := browser.writableLocations()[0]
				if goos == "windows" {
					if reg.values[l.registryKey] != installer.Paths.HostManifestCopy() || len(reg.values) != 1 {
						t.Fatalf("registry = %#v", reg.values)
					}
				} else {
					if len(reg.values) != 0 {
						t.Fatalf("registry written on %s: %#v", goos, reg.values)
					}
					data, err := os.ReadFile(l.manifest)
					if err != nil {
						t.Fatal(err)
					}
					var manifest hostManifest
					if err := json.Unmarshal(data, &manifest); err != nil {
						t.Fatal(err)
					}
					// The same extension id in every browser.
					if manifest.Path != installer.HostPath() || !slices.Equal(manifest.AllowedOrigins, []string{AllowedOrigin()}) {
						t.Fatalf("manifest = %#v", manifest)
					}
				}

				status, err = installer.Remove(id)
				if err != nil {
					t.Fatal(err)
				}
				if status.Enabled || installer.owns(l) || len(reg.values) != 0 {
					t.Fatalf("remove left status=%#v registry=%#v", status, reg.values)
				}
				for _, path := range []string{installer.HostPath(), installer.Paths.Selection(), installer.Paths.Extension()} {
					if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
						t.Fatalf("%s survived remove", path)
					}
				}
			})
		}
	}
}

func TestForeignRegistrationIsLeftAlone(t *testing.T) {
	for _, goos := range []string{"windows", "darwin", "linux"} {
		for _, id := range []string{BrowserChrome, BrowserBrave} {
			t.Run(goos+"/"+id, func(t *testing.T) {
				installer, reg := platformInstaller(t, goos, id)
				if _, err := installer.Setup(id); err != nil {
					t.Fatal(err)
				}
				browser, _ := installer.browser(id)
				l := browser.writableLocations()[0]
				const other = `{"name":"dev.ao.browser_bridge","path":"/elsewhere/host"}`
				// Another install takes the location over.
				if goos == "windows" {
					reg.values[l.registryKey] = "/elsewhere/manifest.json"
				} else if err := os.WriteFile(l.manifest, []byte(other), 0o600); err != nil {
					t.Fatal(err)
				}
				if installer.Status().Enabled {
					t.Fatal("a foreign registration counted as enabled")
				}
				if err := installer.Refresh(); err != nil {
					t.Fatal(err)
				}
				if _, err := installer.Remove(id); err != nil {
					t.Fatal(err)
				}
				if goos == "windows" {
					if reg.values[l.registryKey] != "/elsewhere/manifest.json" {
						t.Fatalf("registry = %#v", reg.values)
					}
					return
				}
				if data, err := os.ReadFile(l.manifest); err != nil || string(data) != other {
					t.Fatalf("foreign manifest changed: %q %v", data, err)
				}
			})
		}
	}
}

func TestRemovingOneBrowserKeepsASharedRegistration(t *testing.T) {
	installer, reg := platformInstaller(t, "windows", BrowserChrome, BrowserBrave)
	status, err := installer.Setup()
	if err != nil {
		t.Fatal(err)
	}
	if got := registeredIDs(status); !slices.Equal(got, []string{BrowserChrome, BrowserBrave}) {
		t.Fatalf("registered = %v", got)
	}
	status, err = installer.Remove(BrowserChrome)
	if err != nil {
		t.Fatal(err)
	}
	if got := registeredIDs(status); !slices.Equal(got, []string{BrowserBrave}) {
		t.Fatalf("registered = %v", got)
	}
	if reg.values[chromeKey] == "" {
		t.Fatal("removing Chrome removed the key Brave reads")
	}
	if _, err := installer.Remove(BrowserBrave); err != nil {
		t.Fatal(err)
	}
	if len(reg.values) != 0 {
		t.Fatalf("registry = %#v", reg.values)
	}
}

func TestRemovingOneBrowserKeepsTheOthersOwnManifest(t *testing.T) {
	installer, _ := platformInstaller(t, "linux", BrowserChrome, BrowserBrave)
	if _, err := installer.Setup(BrowserChrome); err != nil {
		t.Fatal(err)
	}
	status, err := installer.Setup(BrowserBrave)
	if err != nil {
		t.Fatal(err)
	}
	if got := registeredIDs(status); !slices.Equal(got, []string{BrowserChrome, BrowserBrave}) {
		t.Fatalf("setting up Brave dropped Chrome: %v", got)
	}
	chrome, _ := installer.browser(BrowserChrome)
	brave, _ := installer.browser(BrowserBrave)
	if _, err := installer.Remove(BrowserBrave); err != nil {
		t.Fatal(err)
	}
	if !installer.owns(chrome.writableLocations()[0]) || installer.owns(brave.writableLocations()[0]) {
		t.Fatal("remove did not delete exactly Brave's manifest")
	}
	if _, err := os.Stat(installer.HostPath()); err != nil {
		t.Fatal("the host wrapper Chrome still needs was removed")
	}
}

func TestRegistrationFromBeforeBrowserChoiceCountsForTheBrowserInUse(t *testing.T) {
	// Older AO wrote Chrome's key even with only Brave installed.
	installer, reg := platformInstaller(t, "windows", BrowserBrave)
	reg.values[chromeKey] = installer.Paths.HostManifestCopy()
	if got := registeredIDs(installer.Status()); !slices.Equal(got, []string{BrowserBrave}) {
		t.Fatalf("registered = %v", got)
	}
	if err := installer.Refresh(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(installer.Paths.Extension(), "manifest.json")); err != nil {
		t.Fatalf("refresh did not install the extension: %v", err)
	}

	none, reg := platformInstaller(t, "windows")
	reg.values[chromeKey] = none.Paths.HostManifestCopy()
	if got := registeredIDs(none.Status()); !slices.Equal(got, []string{BrowserChrome}) {
		t.Fatalf("registered with no browser detected = %v", got)
	}
}

func TestBraveOnAMacIsNotMistakenForChrome(t *testing.T) {
	installer, _ := platformInstaller(t, "darwin", BrowserBrave)
	if _, err := installer.Setup(); err != nil {
		t.Fatal(err)
	}
	// Setup wrote into Google/Chrome, which does not make Chrome installed.
	status := installer.Status()
	if status.Browsers[0].Installed || status.Browsers[0].Registered || !status.Browsers[1].Registered {
		t.Fatalf("browsers = %#v", status.Browsers)
	}
}

func TestSetupNamedBrowser(t *testing.T) {
	installer, _ := platformInstaller(t, "linux", BrowserChrome)
	if _, err := installer.Setup(BrowserBrave); !errors.Is(err, ErrBrowserNotFound) {
		t.Fatalf("error = %v", err)
	}
	brave, _ := installer.browser(BrowserBrave)
	if _, err := os.Stat(brave.Channels[0].UserDataDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("setup created an unused browser's directory")
	}
	if _, err := installer.Setup("netscape"); !errors.Is(err, ErrUnknownBrowser) {
		t.Fatalf("error = %v", err)
	}
	if _, err := installer.Remove("netscape"); !errors.Is(err, ErrUnknownBrowser) {
		t.Fatalf("error = %v", err)
	}
	// Windows has only a registry value to write, so detection is not required.
	windows, reg := platformInstaller(t, "windows")
	if _, err := windows.Setup(BrowserBrave); err != nil {
		t.Fatal(err)
	}
	if reg.values[chromeKey] != windows.Paths.HostManifestCopy() {
		t.Fatalf("registry = %#v", reg.values)
	}
}

func TestRefreshAddsNoBrowser(t *testing.T) {
	installer, _ := platformInstaller(t, "linux", BrowserChrome, BrowserBrave)
	if _, err := installer.Setup(BrowserChrome); err != nil {
		t.Fatal(err)
	}
	if err := installer.Refresh(); err != nil {
		t.Fatal(err)
	}
	if got := registeredIDs(installer.Status()); !slices.Equal(got, []string{BrowserChrome}) {
		t.Fatalf("registered = %v", got)
	}
	brave, _ := installer.browser(BrowserBrave)
	if _, err := os.Stat(brave.writableLocations()[0].manifest); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("refresh registered a browser the user did not choose")
	}
}

func TestSetupRegistersInstalledChannelsOnly(t *testing.T) {
	installer, chromeDir, root := testInstaller(t)
	if installer.Status().Enabled {
		t.Fatal("enabled before setup")
	}
	status, err := installer.Setup()
	if err != nil {
		t.Fatal(err)
	}
	if !status.Enabled || !status.ExtensionBundled || status.ExtensionVersion != "1.4.0" {
		t.Fatalf("status = %#v", status)
	}
	if len(status.Browsers) != 1 || !status.Browsers[0].Registered || !status.Browsers[0].Installed {
		t.Fatalf("browsers = %#v", status.Browsers)
	}
	if _, err := os.Stat(filepath.Join(root, "Chrome Beta")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("setup created an unused channel's directory")
	}

	var manifest hostManifest
	data, err := os.ReadFile(filepath.Join(chromeDir, "NativeMessagingHosts", HostName+".json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		t.Fatal(err)
	}
	if manifest.Name != HostName || manifest.Type != "stdio" || manifest.Path != installer.HostPath() ||
		len(manifest.AllowedOrigins) != 1 || manifest.AllowedOrigins[0] != AllowedOrigin() {
		t.Fatalf("manifest = %#v", manifest)
	}
	wrapper, err := os.ReadFile(installer.HostPath())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(wrapper), installer.Executable) || !strings.Contains(string(wrapper), "browser-host --endpoint") ||
		!strings.Contains(string(wrapper), installer.Paths.Endpoint()) {
		t.Fatalf("wrapper = %s", wrapper)
	}
	if !strings.HasPrefix(installer.HostPath(), installer.Paths.Root) {
		t.Fatal("host wrapper is outside the AO data directory")
	}
	if _, err := os.Stat(filepath.Join(installer.Paths.Extension(), "pages", "consent.html")); err != nil {
		t.Fatalf("extension not installed: %v", err)
	}

	if err := installer.Refresh(); err != nil {
		t.Fatal(err)
	}

	status, err = installer.Remove()
	if err != nil {
		t.Fatal(err)
	}
	if status.Enabled {
		t.Fatal("still enabled after remove")
	}
	for _, path := range []string{installer.HostPath(), installer.Paths.Extension(), filepath.Join(chromeDir, "NativeMessagingHosts", HostName+".json")} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s survived remove", path)
		}
	}
	if err := installer.Refresh(); err != nil {
		t.Fatal(err)
	}
	if installer.Status().Enabled {
		t.Fatal("refresh re-enabled a removed registration")
	}
}

func TestRemoveKeepsForeignManifest(t *testing.T) {
	installer, chromeDir, _ := testInstaller(t)
	foreign := filepath.Join(chromeDir, "NativeMessagingHosts", HostName+".json")
	if err := os.MkdirAll(filepath.Dir(foreign), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(foreign, []byte(`{"name":"dev.ao.browser_bridge","path":"/elsewhere/host"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if installer.Status().Enabled {
		t.Fatal("a manifest for another data directory counted as enabled")
	}
	if _, err := installer.Remove(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(foreign); err != nil {
		t.Fatal("remove deleted a manifest AO did not write for this data directory")
	}
}

func TestSetupWithoutABrowserFails(t *testing.T) {
	installer, _ := platformInstaller(t, "linux")
	if _, err := installer.Setup(); !errors.Is(err, ErrBrowserNotFound) {
		t.Fatalf("error = %v", err)
	}
}

func TestRemoveKeepsAnotherInstallsRegistryEntry(t *testing.T) {
	first, reg := platformInstaller(t, "windows", BrowserBrave)
	second, _ := platformInstaller(t, "windows", BrowserBrave) // another AO data directory
	second.registry = reg
	if _, err := first.Setup(); err != nil {
		t.Fatal(err)
	}
	if second.Status().Enabled {
		t.Fatal("the other install's registration counted as this one's")
	}
	if _, err := second.Remove(); err != nil {
		t.Fatal(err)
	}
	if reg.values[chromeKey] != first.Paths.HostManifestCopy() {
		t.Fatalf("removing one install unregistered another: %#v", reg.values)
	}
	if !first.Status().Enabled {
		t.Fatal("first install lost its registration")
	}
	if _, err := first.Remove(); err != nil {
		t.Fatal(err)
	}
	if _, ok := reg.values[chromeKey]; ok {
		t.Fatal("owner's remove left the registration behind")
	}
}

func TestDefaultExtensionSourceSitsBesideDaemonDir(t *testing.T) {
	resources := filepath.Join("/Applications", "AO.app", "Contents", "Resources")
	frontend := filepath.Join("/src", "frontend")
	for executable, want := range map[string]string{
		filepath.Join(resources, "daemon", "ao"): filepath.Join(resources, "browser-extension"),
		filepath.Join(frontend, "daemon", "ao"):  filepath.Join(frontend, "browser-extension"),
		// A Windows run from source, as the daily build does.
		filepath.Join(frontend, "daemon", "dev-1796286892943-35380", "ao.exe"): filepath.Join(frontend, "browser-extension"),
	} {
		if got := DefaultExtensionSource(executable); got != want {
			t.Errorf("DefaultExtensionSource(%q) = %q, want %q", executable, got, want)
		}
	}
}
