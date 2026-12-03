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

var (
	// ErrBrowserNotFound means no supported browser is in use on this machine.
	ErrBrowserNotFound = errors.New("no supported browser was found; open Google Chrome or Brave once, then retry")
	// ErrUnknownBrowser means the browser id is not in the browser table.
	ErrUnknownBrowser = errors.New("unknown browser; use chrome or brave")
)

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

func (i Installer) browser(id string) (Browser, error) {
	for _, browser := range i.browsers() {
		if browser.ID == id {
			return browser, nil
		}
	}
	return Browser{}, ErrUnknownBrowser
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
// registers the host with the named browsers, or with every browser in use when
// none is named. Browsers set up earlier stay set up.
func (i Installer) Setup(ids ...string) (Status, error) {
	if i.Executable == "" {
		return Status{}, errors.New("ao executable is unknown")
	}
	targets, err := i.setupTargets(ids)
	if err != nil {
		return i.Status(), err
	}
	// Read before writing: registrations written now must not look earlier.
	selected := i.selected()
	if err := i.register(targets, true); err != nil {
		return i.Status(), err
	}
	for _, browser := range targets {
		if !slices.Contains(selected, browser.ID) {
			selected = append(selected, browser.ID)
		}
	}
	if err := i.saveSelected(selected); err != nil {
		return i.Status(), err
	}
	return i.Status(), nil
}

func (i Installer) setupTargets(ids []string) ([]Browser, error) {
	var targets []Browser
	for _, id := range ids {
		browser, err := i.browser(id)
		if err != nil {
			return nil, err
		}
		if len(browser.writableLocations()) == 0 {
			return nil, fmt.Errorf("%s was not found; open it once, then retry: %w", browser.Name, ErrBrowserNotFound)
		}
		targets = append(targets, browser)
	}
	if len(ids) > 0 {
		return targets, nil
	}
	all := i.browsers()
	for _, browser := range all {
		if browser.installed() {
			targets = append(targets, browser)
		}
	}
	// A registry value is harmless without the browser, and detection can miss
	// an unusual install, so Windows falls back to the first row.
	if len(targets) == 0 && len(all) > 0 && slices.ContainsFunc(all[0].writableLocations(), func(l location) bool { return l.registryKey != "" }) {
		targets = all[:1]
	}
	if len(targets) == 0 {
		return nil, ErrBrowserNotFound
	}
	return targets, nil
}

// register installs AO's files and points the browsers at the host. Without
// overwrite, a location holding someone else's registration is left alone.
func (i Installer) register(browsers []Browser, overwrite bool) error {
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
	for _, browser := range browsers {
		for _, l := range browser.writableLocations() {
			if !overwrite && i.foreign(l) {
				continue
			}
			if err := i.write(l, manifest); err != nil {
				return fmt.Errorf("register native host with %s: %w", browser.Name, err)
			}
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

type selection struct {
	Browsers []string `json:"browsers"`
}

// selected is the browsers the user set up. Several browsers can share one
// registration, so the choice is recorded under the data directory.
func (i Installer) selected() []string {
	if data, err := os.ReadFile(i.Paths.Selection()); err == nil {
		var saved selection
		if json.Unmarshal(data, &saved) == nil && len(saved.Browsers) > 0 {
			return saved.Browsers
		}
	}
	// A registration from before the choice was recorded: the browsers in use
	// that read it, or else the first one that does.
	var owners, inUse []string
	for _, browser := range i.browsers() {
		if !slices.ContainsFunc(browser.locations(), i.owns) {
			continue
		}
		owners = append(owners, browser.ID)
		if browser.installed() {
			inUse = append(inUse, browser.ID)
		}
	}
	if len(inUse) > 0 {
		return inUse
	}
	if len(owners) > 1 {
		return owners[:1]
	}
	return owners
}

func (i Installer) saveSelected(ids []string) error {
	data, err := json.Marshal(selection{Browsers: ids})
	if err != nil {
		return err
	}
	if err := writeFileAtomic(i.Paths.Selection(), data, 0o600); err != nil {
		return fmt.Errorf("record browsers: %w", err)
	}
	return nil
}

// Refresh re-points an existing registration at the current executable and
// extension bundle. It does nothing when Chrome mode is not enabled, never adds
// a browser, and never takes over another install's registration.
func (i Installer) Refresh() error {
	if !i.Status().Enabled {
		return nil
	}
	selected := i.selected()
	var targets []Browser
	for _, browser := range i.browsers() {
		if slices.Contains(selected, browser.ID) {
			targets = append(targets, browser)
		}
	}
	if err := i.register(targets, false); err != nil {
		return err
	}
	return i.saveSelected(selected)
}

// Remove unregisters the named browsers, or all of them when none is named.
// AO's own files go once no browser is left. A registration that another
// selected browser reads stays.
func (i Installer) Remove(ids ...string) (Status, error) {
	for _, id := range ids {
		if _, err := i.browser(id); err != nil {
			return i.Status(), err
		}
	}
	var remaining []string
	if len(ids) > 0 {
		for _, id := range i.selected() {
			if !slices.Contains(ids, id) {
				remaining = append(remaining, id)
			}
		}
	}
	var keep []location
	for _, browser := range i.browsers() {
		if slices.Contains(remaining, browser.ID) {
			keep = append(keep, browser.locations()...)
		}
	}
	var errs []error
	for _, browser := range i.browsers() {
		if len(remaining) > 0 && !slices.Contains(ids, browser.ID) {
			continue
		}
		for _, l := range browser.locations() {
			if !slices.Contains(keep, l) {
				errs = append(errs, i.unregister(l))
			}
		}
	}
	if len(remaining) > 0 {
		errs = append(errs, i.saveSelected(remaining))
		return i.Status(), errors.Join(errs...)
	}
	for _, path := range []string{i.HostPath(), i.Paths.HostManifestCopy(), i.Paths.Selection()} {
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
	selected := i.selected()
	for _, browser := range i.browsers() {
		entry := BrowserStatus{
			ID:             browser.ID,
			Name:           browser.Name,
			ExtensionsPage: browser.ExtensionsPage,
			Installed:      browser.installed(),
			Registered:     slices.Contains(selected, browser.ID) && slices.ContainsFunc(browser.locations(), i.owns),
		}
		locations := browser.writableLocations()
		if len(locations) == 0 {
			locations = browser.locations()
		}
		if len(locations) > 0 {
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
