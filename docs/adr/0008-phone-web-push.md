# 8. The daemon sends standard Web Push to the phone web app

Date: 2027-01-01
Status: Accepted

## Context

The phone web app ([0007](0007-phone-app-static-shell.md)) shows what waits on the
owner, but only while it is open. The owner wants a notification when something on
the Stand needs them. Until now the daemon could push only to the native app,
through Expo's push service (`internal/push`), which a Home Screen web app cannot
use.

Since iOS 16.4 a web app saved to the Home Screen can receive standard Web Push
(RFC 8030, VAPID RFC 8292, message encryption RFC 8291) through Apple's push
service, with no Apple developer account and no push company of ours in between.
WebKit's rules (webkit.org, "Web Push for Web Apps on iOS and iPadOS", "Meet
Declarative Web Push"): the permission is asked only from a tap, inside the
installed Home Screen app; every push must show a notification (a subscription
that does not is revoked, except for the declarative format); the icon badge can
be set from the push; allow `*.push.apple.com`.

## Decision

The daemon sends Web Push itself, from `internal/push/webpush`:

- **Keys.** One VAPID key pair, created on first use, in
  `<data dir>/mobile/webpush-vapid.json` (mode 0600). Only the public key is ever
  returned by an API. Subscriptions (endpoint and the browser's two keys) are in
  `<data dir>/mobile/webpush-subscriptions.json`. Neither file is logged or
  returned. Everything stays under `~/.ao` (AGENTS.md).
- **Where the daemon may call.** A subscription's endpoint is data a phone sends.
  It is accepted only as an `https` address, default port, no user info, whose
  host name is (a subdomain of) `push.apple.com`, `fcm.googleapis.com`,
  `push.services.mozilla.com` or `notify.windows.com`; never an IP address. The
  check runs when the subscription is stored, when the file is loaded and again
  at send time. Redirects are not followed. Errors never contain the address.
- **Gone is gone.** A 404 or 410 from the push service removes the subscription.
- **Payload.** Encrypted with aes128gcm (tested against the RFC 8291 example),
  written in the declarative Web Push JSON format so iOS 18.4 and later shows it
  even if the service worker cannot run, while the service worker still reads the
  same JSON on older systems.
- **Who may subscribe.** The routes (`/api/v1/webpush/*`) use the same
  person's-client gate as answering a Stand card, behind the existing phone
  password. An agent or the CLI cannot change where messages go.
- **General sending side.** `webpush.Service.Deliver(subscription, Notice)` takes a
  title, one line of text, a target inside the app and a tag. What decides that
  a notice is sent (the Stand now; reminders and mail later) is separate.

This adds the daemon's first outbound calls to third-party services on a user's
behalf; the allowlist is the boundary. It adds no inbound route outside the
password and no network bind.

## Consequences

- No third party sees the text: the push service only carries ciphertext (plus
  the endpoint, the time and the size).
- The daemon needs an outbound connection to the push service. Without one a
  message fails quietly; nothing is queued beyond what the push service holds.
- The owner must install the app to the Home Screen and allow notifications;
  in a plain Safari tab the app says so and does not ask.
- A VAPID `sub` claim names who runs the daemon. It defaults to this project's
  public address, never a person's address; `AO_WEBPUSH_SUBJECT` overrides it.
