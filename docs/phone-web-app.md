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
- **Start screens.** One plain graphite picture per iPhone size (`public/splash`, made by
  `frontend/scripts/make-phone-splash.mjs`) so opening the app never flashes white.
- **Where you were.** The tab and the open chat (id and title only, no messages) are kept on
  the phone for six hours, so a page iOS threw away while the phone slept comes back to the same place.
- **Messages.** A line above the tab bar says when the phone has no connection, when a new
  version is ready (Reload or Later, never an automatic reload), and, in Safari only, how to
  add the app to the Home Screen.
- **Service worker.** Only the app's own files, never anything below `/api/`; no chat
  content or other private data is stored.
- **Files from the daemon.** Text files are sent gzip-compressed to a client that asks, with
  `Vary: Accept-Encoding`. Every response carries the content security policy,
  `nosniff`, `no-referrer`, `DENY` framing, a Permissions-Policy that turns off camera,
  microphone, location and payment, and `Cross-Origin-Resource-Policy: same-origin`.

## Not included

- Push notifications.
- Projects on other computers (the Yoobi PC and other linked hosts). Those links are held
  by the desktop app, not by the daemon, so the phone only sees this PC's projects.
- Live streaming of chats: the open chat is read again every 2.5 s (a phone browser drops
  long-lived streams when the app is in the background).
