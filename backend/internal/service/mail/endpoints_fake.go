//go:build mailfake

package mail

import (
	"os"
	"strings"
)

// FakeGoogleEnv names the variable that holds the base address of a fake Google
// server. It is read only by a build made with `-tags mailfake`; in every other
// build this file does not exist, so the variable means nothing.
const FakeGoogleEnv = "AO_MAIL_FAKE_GOOGLE"

// BuildEndpoints points every Google address at the fake server when the variable is
// set, with the same paths Google uses:
//
//	GET  <base>/auth                           the sign-in page the owner opens
//	POST <base>/token                          code and refresh exchange
//	POST <base>/revoke                         sign-out
//	GET  <base>/gmail/v1/users/me/profile      the mailbox (emailAddress, historyId)
//	GET  <base>/gmail/v1/users/me/history      changes since a history id
//	GET  <base>/gmail/v1/users/me/messages     a list, and messages/<id>?format=metadata
func BuildEndpoints() Endpoints {
	base := strings.TrimRight(os.Getenv(FakeGoogleEnv), "/")
	if base == "" {
		return GoogleEndpoints
	}
	return Endpoints{Auth: base + "/auth", Token: base + "/token", Revoke: base + "/revoke", Gmail: base + "/gmail/v1/users/me"}
}
