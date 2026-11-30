package httpd

import "testing"

func TestLANBlocksStagingRoutes(t *testing.T) {
	for _, path := range []string{
		"/api/v1/projects/web/staging",
		"/api/v1/projects/web/staging/",
		"/api/v1/projects/web/staging/sync",
		"/api/v1/projects/web/staging/start",
	} {
		if !isLANControlBlockedPath(path) {
			t.Errorf("%s must stay loopback only", path)
		}
	}
	for _, path := range []string{"/api/v1/projects/web", "/api/v1/projects/staging", "/api/v1/projects/web/live-servers"} {
		if isLANControlBlockedPath(path) {
			t.Errorf("%s must not be blocked", path)
		}
	}
}
