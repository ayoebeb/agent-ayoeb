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
| Assistent | The personal assistant. The tab **is** the conversation: the chat screen (`ChatView`, the same one a chat page uses) under the large title, with its composer (text, dictation through the keyboard, photos). What is sent from there goes through the capture route: the same id on a retry, the draft stays until it has arrived or when the PC is unreachable, and a photo that is too big or not a photo is refused with a plain reason. The owner's own message shows only what they wrote plus the real photo (the `Vastleggen (...)` wrapper and the photo block are cut at display time by `visibleMessageParts`, on the phone and on the desktop; the stored text is unchanged). One button top right opens **Over je assistent**: the on/off switch, what it remembers (each line can be forgotten, with undo; all of it behind a confirm step), the use of today, and that model, folder and daily cap are set on the PC. Off, the tab is a short page with one button, **Zet aan**. On with an empty conversation, three tappable examples only fill the input. Answer buttons in any chat appear only under the message of the card they belong to (the card's own chat turn, `sourceTurnId`), together with the card's title; a card whose message is not certain is shown without buttons and opens the full card. Cards of the assistant show **Assistent** as sender in Voor jou and Doorlopen. The conversation is opened only here: Chats, Voor jou ("Loopt nu" leaves the assistant out) and "Naar de chat" all go to this tab (`nav.openChat` redirects the assistant's session id), never to the ordinary chat page. Right after **Zet aan** a message waits while the chat starts (`Je assistent start op…`), is sent by itself with the same id, and after about 30 s becomes the plain error with **Opnieuw**; the workspace files of the assistant's chat are never asked for. Chosen photos are kept with the draft in IndexedDB (`photo-drafts.ts`) across an app restart until they have arrived. The example **Maak een foto van een bon** opens the photo picker. Pictures in a chat reserve their size before they load and the chat stays at the end while it grows. In every chat, photos and files are staged through `POST /api/v1/sessions/{id}/attachments` and named in the message, so the bubble can show them. See [ADR 0009](adr/0009-personal-assistant.md). | `GET/PUT /api/v1/assistant`, `PATCH/DELETE /api/v1/assistant/notes/{id}`, `DELETE /api/v1/assistant/notes`, `POST /api/v1/assistant/capture` |

## Doorlopen (the swipe deck)

**Voor jou** shows a **Loop ze door** button with the count when two or more cards wait. It
opens a full-height page (`screens/DeckPage.tsx`, the normal way back) with one large card
on top, the next two just visible behind it and "3 van 7". The order is the order of Voor
jou, fixed when the page opens: a card that arrives later goes to the back, a card answered
on the PC only disappears from the rest, and the card in hand never moves.

| Swipe right (do it) | What happens |
| --- | --- |
| Card with a recommended option | That option is the answer (5 seconds **Ongedaan maken**, like any answer). The label on the card names it. |
| Card that asks "Weet je het zeker?" | That step opens; one swipe never completes it. |
| Options without a recommended one, or a question for words | The card opens; nothing is guessed. |
| Test or do card (also with options) | The card opens with its steps, link and command and **Gedaan**; a swipe never says it is done. |
| Derived card (worker approval, usage limit, parked Autopilot) | The card opens; nothing is approved by swipe. |

**Swipe left (Volgende keer)** sets the card aside with the existing `keep` call (5 seconds
undo). A derived card cannot be kept and is only skipped in this round. Two large buttons and
the arrow keys do the same as the swipes (VoiceOver names the action and the card). Tap opens
the whole card (`ItemPage`), back returns to the same spot. The end says "Klaar. 4 gedaan, 3
voor de volgende keer" and nothing else: no streaks, no counters.

- **Postponed cards return by themselves.** `isSetAside` (`lib/voor-jou.ts`) and the daemon's
  `CountWaiting` (`service/stand/count.go`) read the same rule from `keptAt` alone, so nothing
  new is stored: a kept card that has not changed stays under **Later** until 05:00, then
  waits again. The day starts at 05:00, not at midnight, so a card set aside at 23:55 does not
  come back at 00:00. The phone uses its own clock, the daemon the PC's. Both read
  `testdata/waiting_count_cases.json`. On the desktop `keptAt` keeps its meaning (the card is
  still needed, so it is not marked as stale); it does not hide the card there.
- **Feel.** Touch events like the pages (`lib/panel.ts`): the card follows the finger one to
  one, a flick counts by velocity (`swipeVerdict` in `lib/deck.ts`), a vertical move scrolls a
  long card, and a touch within 20 px of the left edge is left to iOS's back gesture. The swipe
  counts at the moment the finger lifts: the card hands itself to a separate flying copy
  (`Flyer`) and the next card can be grabbed at once, so two quick swipes in a row both count,
  and a card never acts twice. A card that is flying cannot be caught; **Ongedaan maken** is the
  way back. A cancelled touch (a call, a system gesture, a second finger) always springs back
  and does nothing, also after a fast drag. The label sits at the bottom of the card, upright,
  on the side the card came from (right swipe: left side; left swipe: right side), so it stays
  on screen at the commit distance on 375 and 430 px wide screens (`lib/deck-layout.test.ts`).
  Every card is opaque: depth is scale, offset and a dim layer in the background colour, in
  both themes. Only `transform` and `opacity` animate. With reduced motion the card still
  follows the finger, and the move away is a short fade.
- **Undo toast.** Short: the answer or **Volgende keer** with **Ongedaan maken**, at most two
  lines and without the card title. Screen readers get the full sentence with the title.
- **Failure and offline.** A failed send brings the card back on top with the normal failure
  line; offline sends nothing and the card springs back with the normal message.

## Uitleg on a card

`ItemPage` (so also from a notification or a row under Daarna) shows an **Uitleg** section: the
orchestrator's reply in the chat turn that wrote the card, like the desktop's
`StandExplanation`. The phone reads it from `GET /api/v1/sessions/{id}/conversation`
(`lib/explanation.ts`), paging back until the turn is whole. A long text starts as its first
lines with **Toon meer**. Cards without a turn say so quietly.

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
