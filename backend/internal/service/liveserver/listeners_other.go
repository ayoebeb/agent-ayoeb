//go:build !windows

package liveserver

// nativeListeners is only available on Windows; other platforms ask lsof or ss.
func nativeListeners() ([]Listener, bool) { return nil, false }
