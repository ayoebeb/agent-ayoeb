# Phone web app

Ayo on an iPhone without a Mac: a web app that Safari puts on the Home Screen.
It is a thin client of the daemon's **Connect Mobile** listener, like
`packages/mobile`, but needs no Xcode, no signing and no store.

- Source: `frontend/src/pwa` (React, its own Vite entry `frontend/vite.pwa.config.ts`).
  It reuses `frontend/src/renderer/lib/stand-model.ts` and `stand-board.ts`, the pure
  Stand rules the desktop uses, so cards, sections and counts agree with the desktop.
- Build: `node frontend/scripts/build-phone-app.mjs` (also run by `npm run build:daemon`;
  `AO_SKIP_PHONE_APP=1` skips it). The output is copied into
  `backend/internal/mobilepwa/app`, which the daemon embeds. That folder is git-ignored.
- Serving: `backend/internal/mobilepwa`, mounted by the LAN listener at **`/m/`**. Static
  files only, `GET`/`HEAD`, no password. Everything under `/api/` keeps the password.
  See [ADR 0007](adr/0007-phone-app-static-shell.md).
- Desktop: **Settings, Connect Mobile** shows the phone app address (one per endpoint,
  HTTPS first), a QR code and the three Add to Home Screen steps.

## What it does

| Tab | Content | API |
| --- | --- | --- |
| Stand | Do now card, chips (Decide, Test, Do yourself, Waiting, Later) with counts, cards. A card opens full screen: options as big buttons, a reply box (no length limit, photos attach), Done, Later, the explanation. | `GET /api/v1/stand`, `POST /api/v1/stand/projects/{p}/items/{i}/answer` and `/keep` |
| Chats | One chat per project orchestrator on this PC, last message and age. A chat shows bubbles, refreshed every 2.5 s while open, and a send box. | `GET /api/v1/orchestrators`, `/projects`, `/sessions/{id}/conversation`, `POST .../conversation/messages` |
| Workers | Running workers with a status dot, project and age. **+ New task** picks a project and starts a worker. | `GET /api/v1/sessions?active=true&kind=worker`, `POST /api/v1/orchestrators/delegate` |

The password is typed once and kept in the phone browser's own storage. **Connection**
in the header (the PC online/offline pill) has Log out. If the password is changed on the
PC, the app returns to the password screen.

## Addresses and HTTPS

All URLs are relative, so the app works on the LAN address
(`http://<pc-ip>:3011/m/`) and behind any reverse proxy that forwards `/m/` and `/api/`
(for example `tailscale serve`). Over plain `http` an iPhone still adds the page to the
Home Screen and runs it full screen; the service worker (offline shell) and the clipboard
API need HTTPS, and the app falls back where it can. For a proxy, forward the `Host`
header (or send `X-Forwarded-Host`): the daemon accepts the app's own origin on
authenticated requests only when it matches the host the request arrived on.

## The installed app on an iPhone

- **Status bar.** The page runs under a translucent status bar (`black-translucent`). iOS
  always draws the clock and battery white, so a strip as tall as the safe area covers the
  top of every screen, sheet and dialog in a dark graphite, in the light theme too. Nothing
  sits under the clock. The page-height correction stays: iOS can still report a window one
  status bar too short.
- **Where you were.** The tab and the open chat (id and title only, no messages) are kept on
  the phone for six hours, so a page iOS threw away while the phone slept comes back to the same place.
- **Messages.** The logic is `useAppNotice` (`lib/app-notices.ts`): the phone has no
  connection, or a new version is ready (Reload or Later, never an automatic reload).
  `AppBanner` only draws it, so a new design can reuse the hook.
- **Service worker.** Only the app's own files, never anything below `/api/`; no chat
  content or other private data is stored.
- **Files from the daemon.** Text files are sent gzip-compressed to a client that asks, with
  `Vary: Accept-Encoding`. Every response carries the content security policy,
  `nosniff`, `no-referrer`, `DENY` framing, a Permissions-Policy that turns off camera,
  microphone, location and payment, and `Cross-Origin-Resource-Policy: same-origin`.

## Notifications

The daemon sends standard Web Push (VAPID, encrypted payload, RFC 8030, 8291 and 8292)
straight to the push service of the phone's maker (Apple, Google, Mozilla or Microsoft).
No third-party push company sits in between. Decisions and reasons:
[ADR 0008](adr/0008-phone-web-push.md).

- **Switch.** On the Projecten tab, **Meldingen** is its own row above **Verbinding**,
  with Aan or Uit on the right. It opens a small sheet with the switch, a **Stuur een
  proefmelding** button and the quiet hours (the one place for all three). The phone asks
  for permission only when the switch is tapped. States in plain Dutch: not on the Home
  Screen yet, blocked in the phone's settings, on, off. Errors are mapped to short Dutch
  sentences (`KNOWN_CODES` in `lib/api.ts`). If the PC refuses the phone, the browser
  subscription is undone so the switch stays off; if the PC lost the phone, the test
  button announces it again once by itself. Turning it on sets the icon badge at once.
  Log out (in the Verbinding sheet) takes the phone off the PC's list. On an iPhone,
  notifications exist only for the app opened from its Home Screen icon.
- **Invitation.** Voor jou shows one quiet question once ("Zal ik het melden als er iets
  op je wacht?", **Zet aan** / **Niet nu**) when notifications are off and possible;
  either answer hides it for good, and **Zet aan** asks for permission from that tap. It
  is not shown when blocked, unsupported or not on the Home Screen.
- **What notifies.** A new card for you that needs a decision, a test or an action; an
  orchestrator waiting for an answer; a parked Autopilot item. Not info and not "later"
  (a later card notifies on its due day), and not again when a card is edited. A question
  that is both a notification and a card sends one message.
- **Calm.** Items within 45 seconds become one message ("3 dingen wachten op je"). Quiet
  hours default to 23:00–07:30 in the phone's own time zone (adjustable on the phone,
  also across midnight and daylight saving changes); what arrives then is held and sent
  as one summary. Nothing is sent for a card that was answered, and nothing for the card
  the owner has open on the phone.
- **Tapping** a notification opens that exact card (`?kaart=<kind>&p=<project>&i=<id>`),
  also when the app was closed. The number on the app icon is the number on the Voor jou
  tab; the daemon counts with the same rules (`service/stand/count.go`), and a shared
  fixture test keeps the two in step.
- **Text.** Project name and card title only, or a fixed sentence for an orchestrator or
  Autopilot item. Never detail, paths, mail content or secrets.
- **Private data.** The VAPID keys and the subscriptions live under the daemon's data
  directory (`mobile/webpush-vapid.json`, `mobile/webpush-subscriptions.json`, mode
  0600), are never logged, and no API returns more than the public key. A subscription
  is accepted only for an `https` endpoint of a known push service, and removed when the
  push service answers 404 or 410.
- **API** (behind the phone password): `GET /api/v1/webpush/config`,
  `POST /api/v1/webpush/subscription`, `.../subscription/remove`, `.../test` and
  `.../viewing` (which card is open on the phone).
- **Service worker.** Besides the offline shell it shows the notification and opens the
  card. It still stores nothing from `/api/` and nothing from a notification.
- **Later steps** (mail replies, reminders) send through the same path:
  `webpush.Service.Deliver(subscription, Notice)`; the Stand rules live in
  `push/standalerts`.

**Failures and restarts.** A message the push service could not take for a reason that may
pass (it is down, busy or answers 429 or 5xx) is repeated after 1, 5 and 15 minutes (a
Retry-After is honoured up to 30 minutes), merged with anything newer and checked again
for quiet hours and answered cards. A message the push service refuses for good (400, 401,
403, 413) and a gone subscription are not repeated. The bundling queue is in memory, but
each subscription keeps the time everything waiting for it was last dealt with. At start,
open decisions, tests and actions that arrived after that time (or after the app was
last opened) are offered again, so a restart in the night still sends the morning
summary and a normal restart announces nothing twice. A "later" card whose due day has
already started is not announced again at start.

Limits: the badge can be stale while the app is closed and a card was answered elsewhere,
until the app opens; a card in the Voor jou list counts as open only when it is opened on
its own screen; a question the orchestrator is waiting on, with no card, is not rebuilt
after a restart.

## Not included

- Projects on other computers (the Yoobi PC and other linked hosts). Those links are held
  by the desktop app, not by the daemon, so the phone only sees this PC's projects.
- Live streaming of chats: the open chat is read again every 2.5 s (a phone browser drops
  long-lived streams when the app is in the background).
