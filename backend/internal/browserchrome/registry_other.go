//go:build !windows

package browserchrome

// Only Windows browsers find native hosts through the registry.
func platformRegistry() hostRegistry { return nil }
