package browserchrome

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
)

// Installer writes and removes Chrome-mode registration.
type Installer struct {
	Paths Paths
	// Executable is the ao binary the host wrapper runs. The daemon pins
	// connecting hosts to this same file.
	Executable string
	// ExtensionSource is the bundled unpacked extension shipped with AO.
	ExtensionSource string
	// Browsers lists the browsers AO can register with. Defaults to the browser
	// table resolved for this platform and user.
	Browsers []Browser
	// registry abstracts the Windows registry for tests; nil uses the
	// platform implementation.
	registry hostRegistry
}

// BrowserStatus reports registration for one browser.
type BrowserStatus struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	ExtensionsPage string `json:"extensionsPage"`
	Installed      bool   `json:"installed"`
	Registered     bool   `json:"registered"`
	// Location is where this browser looks for AO's host: a registry key or a
	// manifest file.
	Location string `json:"location"`
}

// Status is Chrome mode's installation state.
type Status struct {
	Enabled          bool            `json:"enabled"`
	ExtensionID      string          `json:"extensionId"`
	ExtensionPath    string          `json:"extensionPath"`
	ExtensionBundled bool            `json:"extensionBundled"`
	ExtensionVersion string          `json:"extensionVersion,omitempty"`
	HostPath         string          `json:"hostPath"`
	Browsers         []BrowserStatus `json:"browsers"`
}

type hostManifest struct {
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Path           string   `json:"path"`
	Type           string   `json:"type"`
	AllowedOrigins []string `json:"allowed_origins"`
}

// ErrBrowserNotFound means no supported browser is in use on this machine.
var ErrBrowserNotFound = errors.New("no supported browser was found; open Google Chrome or Brave once, then retry")

// registrationMu serializes Setup, Refresh and Remove, so a refresh that has
// seen a registration cannot write it back after Remove returns.
var registrationMu sync.Mutex

// DefaultExtensionSource locates the extension bundled next to the daemon:
// <resources>/daemon/ao → <resources>/browser-extension. Windows dev builds
// (what a run from source uses) nest the binary one level deeper, in
// <frontend>/daemon/dev-<time>-<pid>/ao.exe (scripts/build-daemon.mjs).
func DefaultExtensionSource(executable string) string {
	dir := filepath.Dir(executable)
	if strings.HasPrefix(filepath.Base(dir), "dev-") && filepath.Base(filepath.Dir(dir)) == "daemon" {
		dir = filepath.Dir(dir)
	}
	return filepath.Join(filepath.Dir(dir), "browser-extension")
}

func (i Installer) browsers() []Browser {
	if i.Browsers != nil {
		return i.Browsers
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	return browsersFor(runtime.GOOS, home, os.Getenv("LOCALAPPDATA"))
}

func (i Installer) reg() hostRegistry {
	if i.registry != nil {
		return i.registry
	}
	return platformRegistry()
}

// HostPath is the wrapper the browser launches.
func (i Installer) HostPath() string {
	if runtime.GOOS == "windows" {
		return filepath.Join(i.Paths.Root, "ao-browser-host.bat")
	}
	return filepath.Join(i.Paths.Root, "ao-browser-host")
}

// Setup installs the host wrapper and extension under the data directory and
// registers the host everywhere a detected browser looks for it.
func (i Installer) Setup() (Status, error) {
	registrationMu.Lock()
	defer registrationMu.Unlock()
	if i.Executable == "" {
		return Status{}, errors.New("ao executable is unknown")
	}
	targets := i.targets()
	if len(targets) == 0 {
		return i.Status(), ErrBrowserNotFound
	}
	err := i.register(targets, true)
	return i.Status(), err
}

// targets is every location a detected browser reads, each once. Browsers can
// share one (Windows and macOS), so there is one registration, not one per
// browser.
func (i Installer) targets() []location {
	browsers := i.browsers()
	var channels []Channel
	for _, browser := range browsers {
		for _, channel := range browser.Channels {
			if channel.installed() {
				channels = append(channels, channel)
			}
		}
	}
	// A registry value is harmless without the browser, and detection can miss
	// an unusual install, so Windows falls back to the first row.
	if len(channels) == 0 && len(browsers) > 0 {
		for _, channel := range browsers[0].Channels {
			if channel.RegistryKey != "" {
				channels = append(channels, channel)
			}
		}
	}
	return distinctLocations(channels)
}

// register installs AO's files and points the locations at the host. Without
// overwrite, a location holding someone else's registration is left alone.
func (i Installer) register(targets []location, overwrite bool) error {
	if err := i.install(); err != nil {
		return err
	}
	manifest, err := i.manifestJSON()
	if err != nil {
		return err
	}
	if err := writeFileAtomic(i.Paths.HostManifestCopy(), manifest, 0o600); err != nil {
		return fmt.Errorf("write host manifest: %w", err)
	}
	for _, l := range targets {
		if !overwrite && i.foreign(l) {
			continue
		}
		if err := i.write(l, manifest); err != nil {
			return fmt.Errorf("register native host at %s: %w", l, err)
		}
	}
	return nil
}

// write is the only thing AO puts outside ~/.ao for Chrome mode (see package
// doc).
func (i Installer) write(l location, manifest []byte) error {
	if l.registryKey == "" {
		return writeFileAtomic(l.manifest, manifest, 0o600)
	}
	reg := i.reg()
	if reg == nil {
		return errors.New("the Windows registry is not available")
	}
	return reg.Register(l.registryKey, i.Paths.HostManifestCopy())
}

// owns reports whether the location holds this data directory's registration.
func (i Installer) owns(l location) bool {
	if l.registryKey == "" {
		return i.ownsManifest(l.manifest)
	}
	reg := i.reg()
	return reg != nil && i.ownsRegistration(reg, l.registryKey)
}

// foreign reports whether something other than this data directory registered
// at the location.
func (i Installer) foreign(l location) bool {
	if i.owns(l) {
		return false
	}
	if l.registryKey == "" {
		_, err := os.Stat(l.manifest)
		return err == nil
	}
	reg := i.reg()
	if reg == nil {
		return false
	}
	value, err := reg.Lookup(l.registryKey)
	return err == nil && value != ""
}

// unregister removes the location only when AO wrote it for this data
// directory: the name is shared by every AO install.
func (i Installer) unregister(l location) error {
	if !i.owns(l) {
		return nil
	}
	if l.registryKey != "" {
		return i.reg().Unregister(l.registryKey)
	}
	if err := os.Remove(l.manifest); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// enabled reports whether any browser location holds this data directory's
// registration.
func (i Installer) enabled() bool {
	return slices.ContainsFunc(i.browsers(), func(browser Browser) bool {
		return slices.ContainsFunc(browser.locations(), i.owns)
	})
}

// Refresh re-points an existing registration at the current executable and
// extension bundle, and registers any browser installed since. It does nothing
// when Chrome mode is not enabled, and never takes over another install's
// registration.
func (i Installer) Refresh() error {
	registrationMu.Lock()
	defer registrationMu.Unlock()
	if !i.enabled() {
		return nil
	}
	return i.register(i.targets(), false)
}

// Remove unregisters the host everywhere AO registered it and deletes AO's
// Chrome-mode files.
func (i Installer) Remove() (Status, error) {
	registrationMu.Lock()
	defer registrationMu.Unlock()
	var errs []error
	for _, browser := range i.browsers() {
		for _, l := range browser.locations() {
			errs = append(errs, i.unregister(l))
		}
	}
	for _, path := range []string{i.HostPath(), i.Paths.HostManifestCopy()} {
		if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	if err := os.RemoveAll(i.Paths.Extension()); err != nil {
		errs = append(errs, err)
	}
	return i.Status(), errors.Join(errs...)
}

// Status reports the current registration without changing anything.
func (i Installer) Status() Status {
	status := Status{
		ExtensionID:   ExtensionID,
		ExtensionPath: i.Paths.Extension(),
		HostPath:      i.HostPath(),
		Browsers:      []BrowserStatus{},
	}
	if version, err := extensionVersion(i.ExtensionSource); err == nil {
		status.ExtensionBundled = true
		status.ExtensionVersion = version
	}
	for _, browser := range i.browsers() {
		entry := BrowserStatus{
			ID:             browser.ID,
			Name:           browser.Name,
			ExtensionsPage: browser.ExtensionsPage,
			Installed:      browser.installed(),
			Registered:     slices.ContainsFunc(browser.locations(), i.owns),
		}
		if locations := browser.locations(); len(locations) > 0 {
			entry.Location = locations[0].String()
		}
		status.Browsers = append(status.Browsers, entry)
		status.Enabled = status.Enabled || entry.Registered
	}
	return status
}

// ownsRegistration reports whether the registry's AO host entry points at
// this data directory's manifest.
func (i Installer) ownsRegistration(reg hostRegistry, keyPath string) bool {
	path, err := reg.Lookup(keyPath)
	if err != nil || path == "" {
		return false
	}
	want := i.Paths.HostManifestCopy()
	return sameFile(path, want) || strings.EqualFold(filepath.Clean(path), filepath.Clean(want))
}

// ownsManifest reports whether path is AO's manifest pointing at this data
// directory's host, so Remove never deletes a manifest it did not write.
func (i Installer) ownsManifest(path string) bool {
	data, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	var manifest hostManifest
	if json.Unmarshal(data, &manifest) != nil || manifest.Name != HostName {
		return false
	}
	return filepath.Clean(manifest.Path) == filepath.Clean(i.HostPath())
}

func (i Installer) manifestJSON() ([]byte, error) {
	data, err := json.MarshalIndent(hostManifest{
		Name:           HostName,
		Description:    "Agent Orchestrator browser bridge",
		Path:           i.HostPath(),
		Type:           "stdio",
		AllowedOrigins: []string{AllowedOrigin()},
	}, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(data, '\n'), nil
}

func (i Installer) install() error {
	if err := os.MkdirAll(i.Paths.Root, 0o700); err != nil {
		return fmt.Errorf("create Chrome mode directory: %w", err)
	}
	if err := writeFileAtomic(i.HostPath(), []byte(i.wrapperScript()), 0o700); err != nil {
		return fmt.Errorf("write host wrapper: %w", err)
	}
	if !i.extensionBundled() {
		// Registration still works; the status reports the missing bundle.
		return nil
	}
	if err := replaceDir(i.ExtensionSource, i.Paths.Extension()); err != nil {
		return fmt.Errorf("install extension: %w", err)
	}
	return nil
}

func (i Installer) extensionBundled() bool {
	_, err := extensionVersion(i.ExtensionSource)
	return err == nil
}

func (i Installer) wrapperScript() string {
	if runtime.GOOS == "windows" {
		return "@echo off\r\n\"" + i.Executable + "\" browser-host --endpoint \"" + i.Paths.Endpoint() + "\" %*\r\n"
	}
	return "#!/bin/sh\n# Agent Orchestrator: Chrome native messaging host for the Ayo Browser Bridge.\nexec " +
		quoteShell(i.Executable) + " browser-host --endpoint " + quoteShell(i.Paths.Endpoint()) + " \"$@\"\n"
}

func extensionVersion(dir string) (string, error) {
	if dir == "" {
		return "", errors.New("no extension bundle")
	}
	data, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		return "", err
	}
	var manifest struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(data, &manifest); err != nil || manifest.Version == "" {
		return "", errors.New("invalid extension manifest")
	}
	return manifest.Version, nil
}

// replaceDir copies src to dst through a sibling staging directory so Chrome
// never loads a half-written extension.
func replaceDir(src, dst string) error {
	parent := filepath.Dir(dst)
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return err
	}
	staging, err := os.MkdirTemp(parent, ".extension-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(staging) }()
	err = filepath.WalkDir(src, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(staging, rel)
		if entry.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		return copyFile(path, target)
	})
	if err != nil {
		return err
	}
	old := dst + ".old"
	_ = os.RemoveAll(old)
	if dirExists(dst) {
		if err := os.Rename(dst, old); err != nil {
			return err
		}
	}
	if err := os.Rename(staging, dst); err != nil {
		if dirExists(old) {
			_ = os.Rename(old, dst)
		}
		return err
	}
	return os.RemoveAll(old)
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func dirExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// hostRegistry is the Windows registry's native-host registration. Key paths
// are under HKCU and end in the host name.
type hostRegistry interface {
	Register(keyPath, manifestPath string) error
	Unregister(keyPath string) error
	Lookup(keyPath string) (string, error)
}
