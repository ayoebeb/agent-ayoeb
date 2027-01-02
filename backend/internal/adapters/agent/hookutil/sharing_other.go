//go:build !windows

package hookutil

// isSharingViolation is a Windows matter: elsewhere a rename over an open file works.
func isSharingViolation(error) bool { return false }
