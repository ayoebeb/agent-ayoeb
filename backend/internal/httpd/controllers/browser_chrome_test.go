package controllers_test

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
)

type fakeBrowserChrome struct{ calls [][]string }

func (f *fakeBrowserChrome) ChromeStatus() controllers.BrowserChromeStatusResponse {
	return controllers.BrowserChromeStatusResponse{}
}

func (f *fakeBrowserChrome) SetupChrome(browsers ...string) (controllers.BrowserChromeStatusResponse, error) {
	f.calls = append(f.calls, browsers)
	return controllers.BrowserChromeStatusResponse{}, nil
}

func (f *fakeBrowserChrome) RemoveChrome(browsers ...string) (controllers.BrowserChromeStatusResponse, error) {
	f.calls = append(f.calls, browsers)
	return controllers.BrowserChromeStatusResponse{}, nil
}

func TestBrowserChromeNamesOneBrowserOrAll(t *testing.T) {
	chrome := &fakeBrowserChrome{}
	router := chi.NewRouter()
	(&controllers.BrowserController{Chrome: chrome}).Register(router)
	for _, request := range []struct {
		method, query string
		want          int
	}{
		{http.MethodPost, "", http.StatusOK},
		{http.MethodPost, "?browser=brave", http.StatusOK},
		{http.MethodDelete, "?browser=chrome", http.StatusOK},
		// A typo or an empty name must never mean "every browser".
		{http.MethodDelete, "?browser=firefox", http.StatusBadRequest},
		{http.MethodDelete, "?browser=", http.StatusBadRequest},
	} {
		response := httptest.NewRecorder()
		router.ServeHTTP(response, httptest.NewRequest(request.method, "/browser/chrome"+request.query, nil))
		if response.Code != request.want {
			t.Errorf("%s %q = %d, want %d: %s", request.method, request.query, response.Code, request.want, response.Body)
		}
	}
	want := [][]string{nil, {"brave"}, {"chrome"}}
	if !slices.EqualFunc(chrome.calls, want, slices.Equal[[]string]) {
		t.Fatalf("calls = %v, want %v", chrome.calls, want)
	}
}
