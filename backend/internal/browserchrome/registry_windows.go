//go:build windows

package browserchrome

import (
	"errors"

	"golang.org/x/sys/windows/registry"
)

// Windows browsers read native hosts from the registry, so the manifest stays
// under ~/.ao and only a registry value points at it.
type windowsRegistry struct{}

func platformRegistry() hostRegistry { return windowsRegistry{} }

func (windowsRegistry) Register(keyPath, manifestPath string) error {
	key, _, err := registry.CreateKey(registry.CURRENT_USER, keyPath, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer func() { _ = key.Close() }()
	return key.SetStringValue("", manifestPath)
}

func (windowsRegistry) Unregister(keyPath string) error {
	err := registry.DeleteKey(registry.CURRENT_USER, keyPath)
	if errors.Is(err, registry.ErrNotExist) {
		return nil
	}
	return err
}

func (windowsRegistry) Lookup(keyPath string) (string, error) {
	key, err := registry.OpenKey(registry.CURRENT_USER, keyPath, registry.QUERY_VALUE)
	if err != nil {
		return "", err
	}
	defer func() { _ = key.Close() }()
	value, _, err := key.GetStringValue("")
	return value, err
}
