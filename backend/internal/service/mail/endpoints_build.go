//go:build !mailfake

package mail

// BuildEndpoints are the Google addresses this build talks to: always Google's own.
// There is no setting, file or environment variable that changes them; only a build
// made with the `mailfake` tag can point them at a test server (see endpoints_fake.go).
func BuildEndpoints() Endpoints { return GoogleEndpoints }
