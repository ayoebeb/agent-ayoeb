//go:build mailfake

package mail

import "testing"

func TestAFakeBuildReadsTheFakeServerAddress(t *testing.T) {
	t.Setenv(FakeGoogleEnv, "http://127.0.0.1:4555/")
	got := BuildEndpoints()
	if got.Token != "http://127.0.0.1:4555/token" || got.Gmail != "http://127.0.0.1:4555/gmail/v1/users/me" || got.Auth != "http://127.0.0.1:4555/auth" {
		t.Fatalf("endpoints = %+v", got)
	}
	t.Setenv(FakeGoogleEnv, "")
	if BuildEndpoints() != GoogleEndpoints {
		t.Fatal("without the variable even a fake build talks to Google")
	}
}
