# 7. The phone web app's static shell is served without a password

Date: 2026-12-22
Status: Accepted

## Context

The owner's phone is an iPhone and the owner has no Mac, so the native Expo app
in `packages/mobile` cannot be built. A progressive web app (Safari, Share, Add
to Home Screen) gives the phone an app icon, a full-screen window and the same
Stand, chats and workers, with no store and no signing.

A web app has to be loaded before it can ask for the connection password. The
HTML page, its scripts and styles, the manifest, the icons and a small service
worker are therefore fetched before any credential exists. This collides with the
AGENTS.md hard rule that the LAN listener is served only behind the bearer
password, with `GET /api/v1/identity` as the single exception
([0003](0003-unauthenticated-identity-probe.md)).

## Decision

Serve the phone app's static files under **`/m/`** on the LAN listener without
the password. Nothing else changes: every `/api/` route, every WebSocket and every
event stream keeps its bearer check, lockout and loopback-only blocks.

The exemption is narrow, and each constraint has a test (`internal/mobilepwa`,
`internal/httpd/lan_pwa_test.go`):

- **Only the LAN listener.** The loopback listener does not serve the app.
- **Only `/m` and `/m/...`** on a segment boundary; `/mobile` and `/m2` fall
  through to the password check.
- **Read-only.** `GET` and `HEAD`; anything else is `405`.
- **Embedded files only.** The handler reads a directory compiled into the daemon
  (`backend/internal/mobilepwa/app`), never the disk, a project or a session.
  Dotfiles are refused and `..` cannot leave the root.
- **No user data in the files.** The bundle is built from this repository and is
  the same for every install. It holds no host id, name, address or token; the
  password is typed on the phone and stored in the phone's own browser storage.
- **Confined page.** The files carry a Content-Security-Policy that allows only
  the page's own origin (scripts, styles, `connect-src`), no framing, no
  referrer.

A browser that loaded the app sends an `Origin` header naming the address it came
from. The daemon's browser-origin check already refuses origins it does not know.
It now also accepts an origin that equals the request's own host (or the single
`X-Forwarded-Host` a reverse proxy set), but **only on a request that already
carries the valid bearer password**. The password stays the credential; the origin
rule only stops a hostile page from reusing ambient browser credentials, and a
bearer token is not ambient.

## Consequences

- Anyone who can reach the LAN port can read the app's JavaScript. It is public
  source in this repository and gives no access to the API.
- The app can be used over the plain LAN address, and behind a reverse proxy that
  adds HTTPS (Tailscale serve, a Cloudflare tunnel). All its URLs are relative.
  iPhone Home Screen apps work best over HTTPS; the tunnel is chosen separately.
- A daemon built without the frontend serves a short "phone app not included"
  page instead of the app.
- Any further unauthenticated route still needs its own ADR.
