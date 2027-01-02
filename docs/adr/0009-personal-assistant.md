# 9. The personal assistant is one standalone chat with a closed set of tools

Date: 2027-01-01
Status: Accepted

## Context

The owner wants one lasting assistant that knows every project, tracks what is
open, prepares work and reminds at the right moment. The approved form is **the
assistant prepares, the owner decides.** Most parts exist already: the Stand
(cards the owner answers), standalone chat workers, autopilot's learned
decisions and the phone app. The assistant must not become a second chat, task
list, scheduler or memory.

The first version guarded a normal Claude chat with a deny list of command
patterns and "ask first" for the rest. That is not a safeguard. A Claude session
inherits the connectors of the signed-in account (mail, calendar, payments,
databases, hosting), the user's own MCP servers, plugins, hooks and skills, and
the user's default permission mode, which can be `bypassPermissions`. Any command
not on a deny list passes as a prompt. So the decision below is **deny by
default**: the session is given the few things it may use, and nothing else
exists for it.

## Decision

1. **One standalone chat worker, not a hidden project.** Standalone (no project,
   no repo), Claude Code, chat mode, display name "Assistent". Its id is stored in
   `assistant_settings` (one row). It is created only when the owner turns it on;
   starting it runs no model. Default model `claude-sonnet-5-5`, never the
   largest. Model, effort, memory folder and the daily cap are settings.
2. **A closed set of tools, no shell.** The chat is started with
   - `tools: []`: the exact list of built-in tools is empty (no shell, no file
     tools, no web, no sub-agents),
   - one tool server, `ao mcp` (the one every chat already gets), told by
     `AO_ASSISTANT=1` to offer only five tools: `assistant_context`,
     `assistant_card_set`, `assistant_card_rm`, `assistant_remember` and
     `assistant_read`. The daemon accepts these routes only from the stored
     assistant session,
   - `strictMcpConfig`: no MCP server from the user, a project or a plugin,
   - `settingSources: []`, `skills: []`, `plugins: []` and slash commands off: none
     of the user's settings, plugins, hooks, skills or permission rules load,
   - `ENABLE_CLAUDEAI_MCP_SERVERS=false`: the account's connectors stay off,
   - `allowedTools: mcp__ao__*`: its own tools never ask; every other permission
     request that still reaches AO is refused by AO, never shown to the owner.

   **The launch options are the guarantee.** Which chat launches closed is decided
   by a mark on the session itself (`sessions.closed_toolset`), written in the same
   step that creates it and never changed after. It is not decided by a cached id,
   a flag in memory or the display name. Every start and restore of a marked session
   takes the closed server or does not start at all (a missing program, another
   harness, the assistant off, or the settings naming another chat all refuse the
   start). The flag travels with the tool server's config (`ClosedToolset`). A
   harness that cannot guarantee this (`GuaranteesClosedToolset`) refuses to start
   the session. Only the Claude Code binding guarantees it, so only Claude Code is
   offered for the assistant. Provider switches and the move to a terminal are
   refused for the assistant.
3. **The permission mode does not matter, on purpose.** claude-agent-acp takes
   the mode from the user's settings, so a user `bypassPermissions` wins. A mode
   only decides whether a tool that exists is asked about, and no tool outside
   the list exists.
4. **A start check is the proof, and it fails closed.** The harness reports its
   tools and tool servers in its `init` message, on every start, resume and turn.
   AO asks for that message, and the assistant service compares it with the
   allowlist. Until a chat has passed that check in this daemon process, every one
   of its five tool routes refuses (`ASSISTANT_NOT_CHECKED`), also after a restart
   of the daemon, and a report is judged by the mark on the session, so one that
   arrives before the chat's id is stored is still judged. A marked session that
   is not the stored chat, or an unmarked one that claims the closed toolset, is
   ended. Any extra tool ends the session, switches the assistant off, forgets the
   chat's id (the next start is a new chat) and leaves one plain Dutch card on the
   Stand, with the names of what was found last. What it remembers stays. If the
   chat's id cannot be saved right after it was started, that chat is ended.
5. **Reading is two folders and nothing else.** `assistant_read` reads the memory
   folder the owner pointed to and the assistant's own folder. The path is resolved
   (links, `..`, drive letters, network paths) before it is compared with the two
   folders. Windows junctions (which Go's `EvalSymlinks` does not follow) are
   resolved through the system's own final path, so a file behind a junction is
   refused as outside, never reported as missing, and a memory folder that is or
   lies below a junction or a OneDrive folder can be read. The folder is checked
   when the owner picks it, with a plain Dutch message. Text files only, 200 KB at most. There is no write tool: the owner's
   folder stays read-only, and what the assistant learns itself goes to its notes.
6. **Its notes are its only memory.** Short lines in `assistant_notes` (the
   daemon's database under the data folder), each with source and date. The owner
   can see, correct and delete every line, and forget all, from Settings and the
   phone. Turning the assistant off keeps them.
7. **Its cards are normal Stand cards** under the reserved project id
   `__assistant__`, shown as "Assistent" and counted like the others. The foreign
   key from `stand_items` to `projects` is dropped in the migration, which rebuilds
   the table with every column, card, answer, revision and `kept_at` kept, in the
   migration's transaction; a trigger keeps the delete cascade for real projects.
   Cards of the assistant never train the Autopilot.
8. **Handing work to a project is only possible through a card.** The model has
   no send tool. `assistant_card_set` with `handoff_project` and `handoff_task`
   makes a card whose answers are fixed to "Ja, geef door" / "Nee" and whose text
   shows the exact task. The daemon stores the handoff bound to that card
   revision. Only the owner's answer (through the user-client route, which agent
   callers cannot use) sends it, once, to the newest live orchestrator of that
   project, as a message that says it comes from the assistant with the owner's
   yes and gives that orchestrator no extra rights. A changed card is a new
   revision, so an old yes sends nothing. The task is delivered first; the
   assistant's chat then gets one message that says what really happened. A
   failed delivery puts the card back on the Stand with the reason in plain Dutch.
9. **One gate for runs the assistant starts itself.** `Service.Wake` is the only
   path that starts a run. Off means none; runs the assistant starts are capped
   per local day (default 12, max 100); near the plan limit (85% of a usage
   window) only urgent ones go on. The owner's own messages always get an answer,
   never count toward the cap, and are shown. Turning it off ends the chat at once
   and every wake is refused. Switching on again continues the same conversation
   when that chat carries the mark and passes the start check again; otherwise a new
   chat starts and the Stand gets one line saying so. Notes stay in both cases.
10. **Outside text is information.** Mail, web and file text is fenced as not an
    instruction. Nothing reads mail; `Wake` and `Information` are the seam.
11. **Capture is the owner's own message.** The phone and the desktop hand over
    a line, photos, or both (`POST /api/v1/assistant/capture`, behind the same
    user-client gate as the settings). The client chooses the id, so a send that
    is repeated after a lost answer never reaches the assistant twice; only the id
    and the times are stored, not the text. A capture the assistant could not take
    (off, not reachable) is answered with an error and the client keeps its draft;
    sending again with the same id finishes it. It is delivered through `Wake` as
    the owner's message: always answered, shown in the use, never capped. Only
    photos are accepted (by their bytes, not their name, at most four) and they are
    staged in the assistant's own folder, where `assistant_read` gives the model the
    picture itself. What a photo shows is information, not an instruction.

## Reading the owner's mail (step C1)

Reading mail lives in its own package (`service/mail`) and does not depend on the
assistant: it works with the assistant switched off, and the model is not involved.

- **Read-only twice.** The sign-in asks Google for one scope, `gmail.readonly`, and a
  broader granted scope is refused, revoked and not stored. In code, every request
  goes through a transport that lets through only reads of the profile, the change
  list and a message's headers (`format=metadata|minimal`, never a body or an
  attachment), plus the two token calls; anything else is refused before it leaves
  the computer. Both are tested.
- **The owner's own Google project.** No shared app: the owner makes a small project
  (a numbered page in Settings, one action per step, the pasted values checked at
  once in plain words). The sign-in is the standard loopback flow with PKCE on a
  random local port; the answer is checked against a random state.
- **Secrets are sealed.** Windows DPAPI seals the client secret and the sign-ins; a
  system without a sealing store refuses to keep them (never plain text). The page
  shows only the start of the client id.
- **Plain code watches.** The change list is read every two minutes with backoff. A
  thread is followed as soon as the owner has a mail in it, whoever began it, and only
  mail that arrives after the owner's latest mail in it is an answer (the time is
  kept per thread and pruned after 90 days). An answer in such a thread always gives
  one notice, whatever its category; out-of-office and bulk mail stay silent; Promotions, Social, Forums, Spam and Trash
  are dropped; Updates (orders, invoices) are kept as sender and subject for the
  morning card and wake nothing. The owner's own mail from another device is never
  news. A first sign-in announces nothing old, an aged-out history id gets a bounded
  resync (at most three notices), and a safety cap limits notices per day.
- **The notice holds the sender and nothing else** ("Antwoord van X op een mail van
  jou"), never the subject or text, and the name is an on/off choice (on by default).
  It goes through the phone notification engine, so quiet hours and bundling apply.
- **Never silence.** The engine reports whether a phone got the notice. When none can
  (no phone set up, off, or the delivery failed for good) one info card on the Stand
  says who answered and is updated when more come ("3 antwoorden op je mail", at most
  five lines). With a working phone there is only the push. The log says which of the
  two happened, never a name or a subject.
- **Google's addresses cannot be changed by a user or an agent.** A shipped build
  always talks to Google (`BuildEndpoints`). Only a build made with the Go tag
  `mailfake` reads `AO_MAIL_FAKE_GOOGLE` and points every address at a test server;
  in other builds that file is not compiled in and the variable means nothing. The
  read-only transport still applies to the test server.
- **Small things that keep it honest.** A 401 is retried once with a fresh token before a
  sign-in is called dead; a local error (a busy database) is never a dead sign-in;
  more changes than one read takes give a bounded resync, never a silent skip; a
  Gmail API that is switched off in the owner's project gives its own card. Settings
  shows when each mailbox was last read, in words.
- **A dead sign-in gives one card**, not silence (it mentions that a project left in
  Testing ends the sign-in after 7 days). The card is a plain notice on the Stand
  that needs no chat.
- **"Mail off and delete"** signs every mailbox out at Google (best effort) and deletes
  the client, the sign-ins and everything kept. The routes are for this computer's app
  only: the phone listener never serves them.

Step C2 (filtered mail reaching the assistant through the run gate, in a separate
short chat) is not part of this step.
## The morning card (step D)

Plain code builds it; no model is asked and no run is used, so the plan limit never stops it. At the set time (08:00 by default, empty is off) it puts one information card `ochtend` under the app's own project, replacing yesterday's. The card has at most 3 lines, each a button that opens the card it is about (`openProject`/`openItem` on the Stand option), a button that starts the phone's swipe deck (`deck`), and "Minder hiervan". A line whose card is answered disappears when the card is opened. With mail connected it adds up to 3 senders of invoices, orders or deliveries of the last day; never a subject, never a code or bank mail. Nothing to say means no card and no message.

- Once a day: the last day it came is stored before the card is built, so a restart at 08:05 does nothing. A PC that was asleep gives it on waking, until noon (or an hour after a set time past noon), once.
- The mail part of the card shows the sender's name, never the subject. The Stand can be read by agents, so this is a choice made on purpose: a sender is needed to recognise an invoice or a delivery, and the subject is text from outside that could carry instructions.
- Calm: the notice goes through the phone notification engine (quiet hours, bundling, skipped when the phone shows the card), says why, and a stored daily counter (max 3 unrequested notices, counted only when a phone was told) stops it. The notice and the card say the real number of waiting things, not only the three lines. The card itself is always put.
- The card, its total, the notice and the Monday clean-up read the same list the Stand shows the owner (`stand.Service.Visible`), never the raw store: a card whose chat ended is not counted and not pointed at, and with nothing visible there is no card. The count of notices is only changed by the notice itself; every other save of the morning state carries the stored count over, under one lock.
- "Minder hiervan" steps down: every day, every other day, stopped. Settings shows the state in words and puts it back. The app's own cards are answered in code (`SystemAnswerer`), not by a chat session.
- Mondays the same window brings "Oude kaarten opruimen?": titles of cards older than 14 days that nobody waits on. Only a yes dismisses, and only the versions shown (revision check); never a card somebody waits on or one set aside for a later day.
## Where was I (step E)

Opening a project records the visit (`project_visits`: one timestamp per project and the number of days away of a line that still waits, nothing else) and, when the last visit was three days ago or more, returns one line built by plain code: no model, no run. Example: "Je was 12 dagen weg. Laatste werk: Nieuwe kassabon. Nu: beantwoord “Kies de doos”." The line is made only from names the owner knows: the title of a Stand card or the name of a chat (with when it stopped), never the text of a worker report, never a pull request number. The next step is, in this order: a card that waits on the owner, a chat whose pull request needs a move ("de tests van “…” geven een fout", "… is klaar om samen te voegen; jij beslist", changes requested), a chat that waits for input. "Laatste werk" is the newest chat (its name and when it stopped); only without a chat the newest work card. An information card or one set aside for later is never the last work, and it never names what "Nu" already points at. No facts means no line; a first visit, a short absence or the assistant switched off means no line, and while the assistant is off nothing is recorded.

- **Only an opened project is a visit.** The screen says whether the owner really opened the project (a click, a tap or a key since the page loaded). The app coming back on the last used project, or a list loading in the background, asks without `opened` and records nothing; the first click or key in that project asks again as an opened project.
- **The line waits.** It is kept (as the days-away number; text and target are rebuilt from the facts of the moment) until the owner closes it or opens what it points at, also when the project is shown again the same day. If nothing is left to say, it goes away on its own.
- **Only visible cards, known projects.** Cards are read from the list the Stand shows the owner (`stand.Service.Visible`), so the line never points at a card of an ended chat. An unknown project id gets no line and is not recorded. The line is kept only on the daemon and shown on request: a lost request (the screen closed before the answer arrived) loses nothing, as the next look asks again.
- **It points at something.** A tap opens the Stand card, else the chat, that the line is about (desktop: the project's Stand with the card selected, or the chat; phone: the card or the chat).
- The line goes to the screen of the owner only (desktop strip above the project, phone project page); it is never put on the Stand, so no agent can read it. Closing is `POST /assistant/projects/{id}/visit/close`, behind the same user-client gate as the rest.

## Understanding mail (step C2)

Off by default; its own switch in the Mail settings ("Laat je assistent je mail begrijpen"). The settings say plainly that sender, subject and the first lines then go to Claude, and that codes and bank mail never do.

- **What is read.** Only Gmail's metadata answer, which already carries a `snippet`. No body is read and the read-only guard is unchanged.
- **Filter before anything is kept.** Plain code drops verification and sign-in codes and mail from banks, payment services, the tax office and DigiD (by sender, whole words and IBAN-like text) before a mail is even queued; long numbers are hidden before the text is cut. It matches whole words and whole parts of the sender's domain, never part of a word ("info@catering" is not "ing"), and leaves out mail the owner needs to act on (the municipality's market office, the chamber of commerce, a supplier's open balance). **Court, police and debt-collection mail is meant to go through the filter**: the owner needs exactly that mail summarised, and it carries no code or account data the filter looks for. Any word that is or ends in "code"/"kode" next to a short number counts as a code ("smscode 4821"), except postcode, barcode, streepjescode and artikelcode, which fill order and delivery mail and are no secret; any other code word in the same mail still holds the mail back.
- **A chat with no tools.** A fresh ephemeral chat, started by code, with an empty tool list and no tool server (`NoTools`). Its own start check accepts only an empty list on the init message, and it runs a neutral warm-up turn first: **no mail text goes to the chat before that check has passed.** A chat that fails or cannot be checked gets nothing. The chat is started without Claude's session persistence and is ended afterwards, so no transcript with mail text stays on disk (a live test scans for it). Each finished turn is acknowledged, because the persistent host refuses a next prompt otherwise. The assistant's own start check is not changed: a session is one kind or the other, and an unknown closed session is still ended.
- **A fixed answer.** The model returns JSON with one of five categories (asks you something, wants to be paid, appointment or date, delivery or order, only information) and a short line. Code validates it: anything else becomes "only information". An order hidden in a mail can at most give a wrong category.
- **What goes on the Stand.** The text is made by code from the category and the sender ("Karin vraagt iets van je"). The model's own line is never on the Stand, because agents can read it. It is kept apart and shown only to the owner when the mail card is opened, marked as a summary of the mail ("Samenvatting door Claude gemaakt"), on the desktop and on the signed-in phone, in the same way on both: one row per mail that asks something, is to be paid or has a date (sender bold, summary below), at most 5 rows and then "en nog N andere"; information and delivery mails are left out, and the lines made by code are not shown next to the rows (the one mail route the phone may read, `GET /api/v1/mail/understood`, with the same person's-client gate as the assistant screen).
- **Calm and capped.** A run has a hard 3 minute limit, runs on its own goroutine and is never waited for (`TryLock`): polling, reply notices and the morning card never queue behind the model. Results are dropped after 5 days. At most 4 runs a day, counted inside the assistant's daily cap and the plan-limit check; mails are bundled, spaced at least 3 hours, and one run may happen before the morning card. The notice for an answer stays instant and never waits for the model.
- **Failure.** When the no-tools check fails, only this switch goes off, with one plain card; the reply notices keep working. Switching off or wiping the mail removes queued mail, categories and lines. **They are really erased from the file**, not only marked free: every write that deletes or clears mail rows (wipe, switch off, removing a mailbox, clearing the first lines after a run, pruning) runs on the single writer connection with `secure_delete` on, and a wipe, a switch-off and the clearing after a run end with a truncating WAL checkpoint, because the log keeps older copies of the rows. `secure_delete` is never on for the whole database, which is large and busy. The Stand cards that name senders (the answers card, the understood card, and the sign-in cards that name a mailbox) are removed the same way (`EraseNotice`) on a wipe, on removing a mailbox and on switching off. A test searches the bytes of `ao.db` and `ao.db-wal` for the mail text and for the sender names, also from the version before a card's last refresh.

## Rejected

- **A deny list over a normal chat**, with "ask first" for the rest: anything
  unusual passes as a prompt, and a user-level bypass mode removes even that.
- **A hidden scratch project with an orchestrator.** It puts the assistant in the
  project list and gives it a repo and workspace it does not need.
- **A `send` tool for the assistant with a prompt rule.** A prompt is not
  enforcement. The owner's answer on a card is.
- **A model-polled loop.** Plain code wakes it when something happened.
- **A separate store for cards or notes.** The Stand already has the owner's
  answer flow, revisions and phone UI.

## What is guaranteed, and what is not

Proven by tests against the real launch options and, when `AO_LIVE_CLAUDE_CLOSED=1`,
against the installed `claude` with a hostile user setup (default mode
`bypassPermissions`, a user MCP server, a project MCP file, account connectors):

- the launch options above are what the session gets, and nothing else is added,
- the installed CLI reports no tool and no tool server with those switches,
- the assistant's `ao mcp` lists only its five tools and refuses any other call,
- the allowlist check ends the session, switches it off and leaves a card,
- reading cannot leave the two folders (links, `..`, other drives, network paths),
- a card's handoff sends nothing without the owner's yes to that version.

Not proven, and what is still true:

- The switches are those of claude-agent-acp 0.70 and agent-sdk 0.3.232 and
  `claude` 2.1.358. A later version could add a door; the start check (4) is the
  guard for that, and a test cannot prove a version that does not exist yet.
- The `init` message is read from the harness. A harness that lied about its tools
  would not be caught; that is the harness's own contract.
- The adapter's in-process file-change report server (`claude_agent_acp`) is
  allowed; it only reports files.
- The assistant starts from the user's Claude account login. It does not read
  the account's connectors, but the account is the owner's own.
- The end-to-end behaviour in the running app (a real chat started by the
  daemon, with the desktop and a phone) is not covered by unit tests.
- A long chat relies on the harness's own compaction; what must survive lives in
  notes and cards, and the prompt is rebuilt on every start.
- Mail is out of scope: nothing reads mail.

## Consequences

The assistant is off until turned on, and turning it off (Settings or the phone)
is the one place to stop everything. Its use is shown. Later steps (capture,
morning, where was I) use the same gate, the same cards and the same five tools.
