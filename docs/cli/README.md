# AO CLI

The `ao` CLI is a thin Go/Cobra client for the local Agent Orchestrator daemon.
It opens the desktop app and discovers, inspects, or stops its daemon through the
loopback HTTP surface and the `running.json` handshake. It must not open SQLite
directly or call runtime, workspace, tracker, or agent adapters in-process.

When using the CLI directly from a shell, make sure the daemon is running first
by opening the desktop app or running `ao daemon` under a service manager. Product commands such as
`ao agent ls` and `ao spawn` call the loopback daemon and will fail with a
"daemon is not running" error if no `running.json` points at a live process. From
a source checkout, build and run the local binary explicitly, for example:

```bash
cd backend
go build -o ./bin/ao ./cmd/ao
./bin/ao agent ls
```

## Current commands

Every product command resolves to a daemon HTTP route. Run `ao <command>
--help` for the authoritative flag shape.

### Daemon control

| Command                       | Purpose                                                                                                                           |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `ao start`                    | Open the desktop application, downloading a release if necessary; the app supervises its daemon.                                                                        |
| `ao stop`                     | Gracefully stop the daemon via loopback `POST /shutdown` after verifying daemon identity.                                         |
| `ao status` / `--json`        | Report daemon state from `running.json`, process liveness, `/healthz`, and `/readyz`.                                             |
| `ao doctor` / `--json`        | Check config, data directory, DB-file presence, daemon state, `git`, and (on Darwin/Linux) `tmux`; on Windows conpty is built in. |
| `ao completion <shell>`       | Generate completions for `bash`, `zsh`, `fish`, or `powershell`.                                                                  |
| `ao version` / `ao --version` | Print build metadata.                                                                                                             |
| `ao daemon`                   | Run the daemon in the foreground (normally supervised by the desktop app or an OS service manager).                               |
| `ao remote-host status/enable/disable` | Inspect or toggle this machine's authenticated remote listener through the local daemon. |
| `ao remote-host link` | Add this machine to your AO account by signing in from another device; it then gets a fixed address. |

For a self-hosted machine, use the [host setup command](../self-hosted-remote.md)
to install the daemon with its Claude Chat runtime and start the OS user
service. With `cloudflared` installed, setup `--tunnel` calls `ao remote-host
enable --tunnel-only`: its authenticated listener binds only to loopback. At a
terminal it then runs `ao remote-host link`; otherwise, or when the sign-in
does not finish, it prints the host ID, address, and pairing password for
**Settings → Remote hosts** on another desktop. Direct
`ao remote-host enable --tunnel` keeps both LAN and Cloudflare access for users
who deliberately want both. Check `ao remote-host status` when the HTTPS
address is ready.
Running `enable` again prints the current details without rotating the
password. `status` shows the password from the host's local shell. The LAN
listener uses plain HTTP; do not publish its port directly to the internet.
Cloudflare terminates tunnel TLS and can see its traffic. Until the machine is
linked to an account, by `ao remote-host link` or a signed-in desktop adding
it, it uses a quick tunnel whose address changes on restart; once linked, it
moves to a fixed address.

`ao remote-host link` prints a sign-in link and a QR code, then waits up to 5
minutes. Open the link on any device, check that it shows the same code, and
sign in: the machine joins that AO account, every device signed in to it lists
the machine within about 30 seconds, and the machine keeps none of the sign-in.
`--label` sets the name devices show (default: the name the account already
has for the machine, else the hostname); `--no-qr` prints only the link. On a
LAN-only listener it adds a Cloudflare tunnel, as `enable --tunnel` does. Run
it again to move the machine to another account. An agent
without a terminal runs it in the background and reads its output; see
[Set up a VM as an agent](../self-hosted-remote.md#set-up-a-vm-as-an-agent).

### Product commands

| Command                             | Daemon route                                   |
| ----------------------------------- | ---------------------------------------------- |
| `ao project add`                    | `POST /api/v1/projects`                        |
| `ao project ls`                     | `GET /api/v1/projects`                         |
| `ao project get <id>`               | `GET /api/v1/projects/{id}`                    |
| `ao project set-config <id>`        | `PUT /api/v1/projects/{id}/config`             |
| `ao project rm <id>`                | `DELETE /api/v1/projects/{id}`                 |
| `ao agent ls`                       | `POST /api/v1/agents/readiness/ensure` (`display`) |
| `ao agent ls --refresh`             | `POST /api/v1/agents/refresh` (forced checks) |
| `ao automation create/list/get/update/delete/runs` | `POST/GET/PATCH/DELETE /api/v1/automations` |
| `ao cue create/list`                | `POST/GET /api/v1/projects/{id}/cues`         |
| `ao spawn`                          | Targeted launch ensure, then `POST /api/v1/sessions` |
| `ao session ls`                     | `GET /api/v1/sessions` plus per-session PR summaries; shows branch, PR, CI, review, unresolved threads, activity, and age. |
| `ao session get <id>`               | `GET /api/v1/sessions/{id}`. `--transcript N` also reads `GET /api/v1/sessions/{id}/conversation` for chat sessions on the local daemon. |
| `ao session kill <id>`              | `POST /api/v1/sessions/{id}/kill`              |
| `ao session restore <id>`           | `POST /api/v1/sessions/{id}/restore`           |
| `ao session exit-agent <id>`        | `POST /api/v1/sessions/{id}/exit-agent`        |
| `ao session resume-agent <id>`      | `POST /api/v1/sessions/{id}/resume-agent`      |
| `ao session switch-account <id>`    | `PUT /api/v1/agents/accounts/sessions/{id}`    |
| `ao agent accounts`                 | `GET /api/v1/agents/accounts`                  |
| `ao session rename <id> <name>`     | `PATCH /api/v1/sessions/{id}`                  |
| `ao session cleanup`                | `POST /api/v1/sessions/cleanup`                |
| `ao session delete <id>`            | `DELETE /api/v1/sessions/{id}`                 |
| `ao session claim-pr [<id>] <pr-ref>` | `POST /api/v1/sessions/{id}/pr/claim`        |
| `ao session approvals ls <id>`      | `GET /api/v1/sessions/{id}/conversation` (newest 500 entries), filtered to pending approval and input requests. |
| `ao session approvals resolve <id> <request-id>` | `POST /api/v1/sessions/{id}/conversation/approvals/{requestId}/resolve` (`--decision`) or `.../conversation/inputs/{requestId}/resolve` (`--action`). |
| `ao orchestrator ls`                | `GET /api/v1/orchestrators`                    |
| `ao send`                           | `POST /api/v1/sessions/{id}/send`              |
| `ao report ...`                     | `POST /api/v1/reports`                         |
| `ao preview [url]`                  | `POST /api/v1/sessions/{id}/preview`           |
| `ao preview start/status/stop`      | `POST/GET/DELETE /api/v1/sessions/{id}/preview/server` |
| `ao browser ...`                    | `GET /api/v1/browser/status`, `POST /api/v1/browser/commands` |
| `ao browser chrome status\|setup\|remove` | `GET`, `POST`, `DELETE /api/v1/browser/chrome` |
| `ao hooks <agent> <event>`          | `POST /api/v1/sessions/{id}/activity` (hidden) |

`ao agent ls` asks the daemon to ensure display readiness, then prints the
existing table or legacy JSON projection. The daemon alone decides whether a
native check is needed. `--refresh` is a deprecated compatibility flag that
forces fresh installation and authentication checks before printing.

`ao spawn` resolves project context in this order: explicit `--project`,
`AO_PROJECT_ID`, `AO_SESSION_ID` (by fetching the current session from the
daemon), then the current working directory matched against registered project
paths. If `AO_SESSION_ID` is set but the session cannot be fetched, pass
`--project` explicitly. Use `ao spawn --standalone --agent <agent> --name
<name>` to launch a worker in an AO-managed plain directory without resolving
or registering a project. Standalone sessions do not support orchestrator,
branch, issue, or PR-claim options.

`ao session claim-pr <pr-ref>` attaches a PR to the current worker by reading
`AO_SESSION_ID`. From an orchestrator or external shell, pass the target
explicitly with `ao session claim-pr <session-id> <pr-ref>`. The explicit form
remains supported for backward compatibility and cross-session coordination.

Both `ao session claim-pr` and `ao spawn --claim-pr` claim ownership metadata
only. The claim step does not check out a branch or change HEAD, so
`branchChanged: false` renders as `checkout: not performed; workspace unchanged`
without asserting that HEAD matches the provider PR. `ao session claim-pr --json`
preserves that field; `spawn` has no JSON mode. Verify the branch and HEAD before
editing or pushing. Automatic checkout is deferred until exact-head verification,
takeover, concurrent provider changes, and worktree preservation can be handled
together.

`ao report` persists a worker-originated coordination claim before reporting
success. Checkpoints, free-form messages, and output-only reports batch until
another flush or the first report's one-hour fallback. The first `--done`
report opens a fixed five-minute settlement window. `--needs-input` delivers
immediately without interrupting current orchestrator work. `--stuck` requests
an interrupt at most once per worker every three minutes and coalesces equal
repeats. Reports route to the active project orchestrator at each attempt and
remain pending when none is active. AO never spawns an orchestrator to deliver
a report.

Scheduled delivery and exact same-turn user-message piggyback use Chat's
durable semantic message boundary. Supported TUIs acknowledge delivery only
after their native prompt hook reports acceptance of the exact durable batch
identity. A successful terminal write is never acknowledgement. Reports remain
pending for TUI adapters that cannot expose this semantic boundary.

`GET /api/v1/reports?projectId=<id>` is the read-only persisted report
projection. Consumers such as Project Summary can read ordered report facts
and outputs through it without claiming, acknowledging, waking, or interrupting
delivery.

If `--agent` / `--harness` is omitted, `ao spawn` uses the resolved project's
`worker.agent` config. Before spawning, the CLI performs one targeted launch
ensure. It fails early for unsupported or definitely missing harnesses and
warns-but-continues for unauthorized or unknown observations; daemon session
creation repeats launch validation and native launch remains authoritative.
`--skip-agent-check` suppresses only the CLI warnings and early check, never the
daemon validation.

Standalone spawns require `--agent` because there is no project configuration
from which to resolve a default harness.

`ao spawn --output artifact` marks a worker whose deliverable is a file rather
than a pull request. The daemon persists the kind with the session and adds an
artifact-delivery section to the worker's system prompt, including after
restore and agent switching. It does not change derived status or the Kanban
column: the session shows artifact output once a file exists in its artifact
directory. Any other value exits 2; the API rejects unknown `requestedOutput` values
with `400 INVALID_REQUESTED_OUTPUT`.

`ao preview` resolves its session from the `AO_SESSION_ID` environment variable
(it is meant to run inside a session), not a flag. With no argument it
autodetects an `index.html` in the session workspace. Relative file targets are
resolved from the session workspace root, regardless of the shell's current
directory, and served through AO's confined loopback preview origin. Absolute
paths and `file://` URLs must resolve inside that workspace; explicit HTTP and
HTTPS targets remain regular browser URLs.

`ao preview start [configuration]` loads `.ao/launch.json` from the session
workspace, starts that exact command under a session-owned supervisor, selects
or records its loopback port, waits for readiness, and opens application
targets in the Browser panel. `status` reports bounded recent logs and `stop`
terminates the managed process tree. Multiple configurations must be selected
by name; AO does not assign confidence scores to arbitrary localhost servers.
This is an optional, reusable project configuration, not a prerequisite for
preview. Agents must not create it automatically. Static HTML and Markdown use
the direct file preview and must not cause package-manager scaffolding,
dependency installation, or a development server to be introduced.

`ao notify-user --waiting "<one-line question>"` is how a project orchestrator
tells the human it ended its turn waiting for them (a pending approval or input
request already does this on its own). With `--no-card`, for a question an
`ao stand set` item already holds, it notifies and waits the same way but adds no
Stand card of its own. It resolves the session from
`AO_SESSION_ID` and is refused for a worker. The daemon records one open
`orchestrator_waiting` notification per wait: a toast and sound, a phone push,
the app badge and a sidebar marker, all titled "<project>: orchestrator is
waiting for you" (the daemon stores it in English; the desktop app shows it in
the user's own language). It closes when the human replies (a worker's message does not count), when
the orchestrator runs `ao notify-user --clear`, or when the session ends; it is
announced once more after the delay set in Settings (10 minutes by default) and
never again. Declaring the same question while it is open is a no-op. The question
also becomes a card on the Stand: one per orchestrator, never merged with an item.

`ao stand set|rm|ls` is how a project orchestrator keeps the Stand screen current
(what waits on the human, and what runs or waits on someone else). Items are
stored per project and upserted by `--id`; live workers, reviews, PR state,
usage-limit pauses and Autopilot parked items are derived by the daemon on every
read and never stored.

Three rules:

1. **An answer is only a message.** It goes to the orchestrator as
   `Antwoord op '<title>': <label>`, delivered like `ao send`. The card stays,
   collapsed to "Sent: ...", and no `notify-user` question closes.
2. **A card goes away only** when its orchestrator updates or removes it, the
   human dismisses it, or a day after it was answered.
3. **A new revision is a new, open card.** An answer or dismissal names the
   `revision` the human saw; a replaced one is refused, and an answer already on
   its way stays with the old revision.

The human answers and dismisses in the app or on a paired device; both listeners
require the user-client gate, so the CLI, agents and other local processes
cannot. An answer is sent once: a named refusal reopens the card, and a send that
fails any other way leaves it answered and marked `unconfirmed`. A
`notify-user` question is closed by `ao notify-user --clear`, a new question, or
the human replying in the chat; a pause ending for any other reason leaves it
open. A question card belongs to its orchestrator alone: no item covers it,
declaring the same words changes nothing (also while an answer is on its way), and
new words are a new, open revision. A question card does not count towards the 50-item limit. On the LAN
listener, only reading, answering and dismissing are reachable, with email
addresses masked.

`ao autopilot` runs one task to completion without the human. The human starts
it (`ao autopilot start "<task>" --session <id>`, or the Autopilot control in the
app); an agent cannot switch it on or off for itself, because the CLI sends the
calling session and the daemon refuses an agent on those routes. While a run is
open the daemon sends the session the task and its rules, then at every turn end
(the lifecycle manager's idle transition, for Chat and terminal sessions alike)
sends the task again with the iteration, the recorded acceptance criteria and
what is still open, until the agent runs `ao autopilot done --evidence`. `done`
finishes the run only when the gates pass: criteria recorded, evidence given, an
approved AO review of each open PR's exact head, and green CI. CI that cannot
start is recorded as a gap by `--ci-cannot-run`, never counted as a pass. The loop
parks itself, with one notification, at the iteration cap (30 by default,
`PATCH /api/v1/settings/autopilot`) and after three iterations in a row with no
change to the workspace, the PRs or the recorded evidence. `ao notify-user
--waiting` does not notify the human while a run is open for that orchestrator;
the agent decides and records it with `ao autopilot decide`. Permission requests
of the run's Chat session and of the project workers started after the run began
are answered by a policy: allow inside the workspace, deny the hard limits (money,
CI, main, deleting outside the workspace, admin, messaging outsiders, credentials,
other PCs) and park the denied item with one notification; `gh pr merge` is
decided against the PR's review and check facts. A terminal session's prompts
cannot be answered through the API, so a run on one parks if a prompt sits
unanswered for about 90 seconds. `POST /api/v1/autopilot/stop` ends every open
run and interrupts the sessions' current turns (the emergency stop). Usage-limit
pause is a marked integration point (`autopilot.UsageLimitCheck`) for the
usage-limit state of PR #23; until it is wired the loop never pauses.

Autopilot learns how the owner decides (it builds on the Autopilot work above and
needs it). Each question an orchestrator declares with `ao notify-user --waiting`,
and the owner's next message to that orchestrator, is stored as a pair in
`<data dir>/autopilot-learning/learning.json` (storage is local, but the profile
update below sends the questions, options, answers and rules to Claude); `ao autopilot
learn --import` reads past orchestrator transcripts once (Claude's
`~/.claude/projects` and each saved account's `projects` folder, orchestrator
folders only, human messages only) for more pairs. A short profile of global and
per-project rules is kept from the pairs by a Sonnet call through the owner's own
`claude` command (never Opus; incremental, five or more new pairs or one
correction at a time). `ao autopilot advise --question ...` gives the agent that
profile and the three to five most similar past decisions; `ao autopilot decide`
takes `--based-on <pair ids>` and `--confidence high|medium|low`, written into the
log, and low confidence means the safest option that can be undone. An Undo is fed
back as a correction. Parked items are batched into one notification per run once
the oldest has waited 15 minutes, and a usage limit under Autopilot waits for the
reset unless a profile rule clearly allows another account. The hard limits are
enforced before and after anything learned and cannot be changed by a rule. The
owner reads and edits all of it under Settings, Autopilot, What Autopilot learned
(`GET /api/v1/autopilot/learning`; user-only routes, an agent gets a 403).

When a browser-displayable file is the requested artifact, agents should call
`ao preview <workspace-path>` immediately after creating or materially updating
the primary output. Markdown, HTML, PDF, SVG, and common images can be served
directly. Supporting assets must not replace an active application preview.

`ao browser` also resolves its target from `AO_SESSION_ID`, but controls the
session-owned live Electron browser rather than only setting its preview URL.
The target-isolated command set includes `status`, `open`, `snapshot`, `click`,
`dblclick`, `focus`, `fill`, `type`, `press`, `hover`, `scroll`,
`scrollintoview`, `drag`, `select`, `check`, `uncheck`, `get`, `highlight`,
`unhighlight`, `tabs`, `tab new`, `tab select`, `tab close`, `frame`, `dialog`,
`wait`, `screenshot`, `network start/status/list/stop/clear`, `console`, and
`errors`. The native engine is bound internally; there is no second command or
connection setup. Logical tab IDs remain stable for the session, and allowed popups
become AO browser tabs rather than separate OS-browser windows. The AO desktop
app must be open because Electron owns the `WebContentsView`.
References from a snapshot are invalidated after navigation or DOM replacement;
they are also invalidated when changing tabs. Take another snapshot when a
command reports `STALE_REFERENCE`.
Browser waits cover load completion, text or selector appearance and
disappearance, URL matching, fixed delays, and a configurable DOM-stability
window for HMR-driven verification.
Temporary browser profiles are isolated per worker. Named profiles persist and
can be reused across sessions, intentionally sharing cookies and storage.
Profile selection does not broaden the session authorization on browser commands.
Network capture is disabled by default and must be started explicitly. It is
scoped to the active tab at start time, expires after 60 seconds by default
(maximum 300), retains at most 200 in-memory entries, and is cleared with the
tab/session. Captured data is metadata-only: request and response bodies are
never read, sensitive headers are omitted, and URL credentials, fragments, and
query values are redacted.

`go run .` in `backend/` remains a compatibility wrapper around the daemon.

Merge a tracked PR with its full URL and the head SHA you reviewed:

```bash
ao pr merge 42 --url https://github.com/acme/widgets/pull/42 --expected-head-sha <sha>
```

Both flags are required. The URL identifies the repository, and the daemon
rejects the request if the tracked or provider head has changed. A rejected
head must be reviewed again before retrying with a new SHA.

PR actions are available through `ao pr merge` and
`ao pr resolve-comments`. Review actions are available through `ao review ls`,
`ao review trigger` (also `execute` and `restart`), `ao review cancel` (also
`stop`), and `ao review submit`.

## Disk use and limits

`ao disk` reports what uses the disk. `ao disk --temp` lists what takes space
outside the worktrees and what a cleanup would do with each entry: `would remove`,
or `kept` with the reason. It covers Claude scratch folders of ended sessions
untouched for 7 days, clones and caches agents left in the temp folder, old
`ao-*` folders, session temp folders of ended sessions, AO's own Go build cache (`AO_GOCACHE`)
set against its size limit (10 GB by default), and `~/.ao/daemon.log` once it is
50 MB or more (the log the desktop app writes, whatever `AO_DATA_DIR` says).

Neither command removes anything. A
folder is listed as `would remove` only when AO made it (a session temp folder)
or it is an old scratch or test folder, and it holds no git checkout, `.env` or
local settings or database file, link or junction, and can be read in full. The
Go cache needs to be over its limit and every entry `go clean -cache` would delete
(the two-hex shards and `log.txt`, checked at the exact paths Go opens) must be
named the way Go names them, with no subfolder or link, and its README must be a
plain file. The temp folder of an ended session is always `kept` for now: the
session row says it ended, not that its runtime or provider stopped, and AO does
not record that. Anything else is `kept`, with the reason. The same list is in
Settings, General, Storage.

### Cleaning up

Nothing is cleaned automatically, and the only thing AO can clean is its shared
Go build cache: the folder the daemon was started with in `AO_GOCACHE` (an
absolute path). The daily launcher sets it to the same folder it gives sessions
as `GOCACHE`; an `extraEnv.GOCACHE` override is not named unless `extraEnv` also
sets `AO_GOCACHE`. Without it there is nothing to trim, and no folder is ever guessed
from the data directory. `ao disk clean` is a dry run: it prints what a trim to the size
limit would remove, and gives the plan an id. `ao disk clean --apply <plan id>`
(valid for one hour, once) removes only entries of that plan that still pass a
fresh check, and says what it left and why. Settings, General, Storage shows the
same plan with a "Remove these" button.

The trim takes the oldest entries first, only plain files at the exact paths Go
uses. It does not remove while a `go`, `compile`, `link`, `asm`, `vet` or `cgo`
process runs, but it checks for one every 2 seconds, not continuously. An entry with a time in the last 2 hours stays (Go renews it at most hourly,
so it may be in use), and so does one used since the plan. Builds are not
otherwise coordinated: one that starts during the trim and loses an entry fails
once and rebuilds it. Each removal goes through a handle on the very shard folder
the scan listed, so a link or another folder swapped in at its name cannot
redirect it. Also kept: the executable folders Go keeps
for `go run` and `go tool`. A cache holding anything Go did not name is kept
whole.

Every removal is written ahead to `<data dir>/disk-cleanup.log`: `removing`, with
the time, path, size and reason, is flushed to disk before the file goes, and
`removed` or `not removed` follows. If the log cannot be written, the trim stops.

Worktrees, the database, temp folders and `daemon.log` are only reported.

### What closing a session does

`ao session kill` already removes the session's worktree: it keeps the worktree only when `git status` shows changes or untracked
files, git has it locked, a shell terminal cannot be closed, or teardown fails.
Git-ignored files (including `.env` and local settings) go with the directory,
unpushed commits stay on the branch, and the project's pre-remove commands run
first. A session that ends because its pull requests merged goes through the same
path; one that ends because its issue closed keeps its worktree until
`ao session cleanup`.

Each worker gets `TMP`, `TEMP` and `GOTMPDIR` at `<data dir>/temp/<session>`
(`GOCACHE` stays shared). That only creates a folder, marked `.ao-session-temp`,
and a project that sets these variables keeps its own.

Below 15 GB of free space AO creates no new worker worktree (a new session, or a
restore that has to check the worktree out again; reattaching an existing
checkout still works). Orchestrators are never refused: a project has one, and
you need it to deal with a full disk, so starting or replacing it works and notifies you once a day; running sessions continue. This guard never
removes anything. Set the minimum, or switch it off, in Settings, General,
Storage.

## Configuration

The CLI and daemon share the same environment-driven config:

| Var                   | Default              | Purpose                                                                                        |
| --------------------- | -------------------- | ---------------------------------------------------------------------------------------------- |
| `AO_PORT`             | `3001`               | Loopback daemon port.                                                                          |
| `AO_RUN_FILE`         | `~/.ao/running.json` | PID/port handshake.                                                                            |
| `AO_DATA_DIR`         | `~/.ao/data`         | SQLite data directory.                                                                         |
| `AO_REQUEST_TIMEOUT`  | `60s`                | REST request timeout.                                                                          |
| `AO_SHUTDOWN_TIMEOUT` | `10s`                | Graceful shutdown cap. Also scales how long a new daemon waits for the data dir, which is derived from the sum of all shutdown step caps (see `AO_DATA_DIR_LOCK_WAIT`). |
| `AO_INSTALLER_SHUTDOWN_TIMEOUT` | about `285s` | How long the daemon waits at shutdown for an agent CLI install or update it started to stop and clean up. Never less than `AO_SHUTDOWN_TIMEOUT`. A new daemon on the same data directory waits for this too. Tests set it low. |
| `AO_DATA_DIR_LOCK_WAIT` | about `620s` | How long a new daemon waits for a predecessor on the same data directory to release the lock. Derived from the shutdown step caps. Tests set it low. |
| `AO_KEEP_DAEMON`      | unset (off)          | Keep the desktop app's daemon running after the window closes; stop only via `ao stop`. (fork) |
| `AO_DISABLE_GPU`      | unset (off)          | Skip Chromium hardware acceleration; escape hatch for broken Linux GPU drivers.                |

The primary daemon always binds `127.0.0.1`. Connect Mobile is a separate,
opt-in authenticated listener; see [network boundaries](../architecture.md#multi-listener-architecture-loopback--lan).

## Manual smoke test

```bash
cd backend
go build -o /tmp/ao ./cmd/ao

tmp=$(mktemp -d)
export AO_RUN_FILE="$tmp/running.json"
export AO_DATA_DIR="$tmp/data"
export AO_PORT=3037

/tmp/ao status --json
/tmp/ao doctor
/tmp/ao daemon &
# In another shell with the same AO_* values, after /readyz succeeds:
/tmp/ao status --json
/tmp/ao stop
/tmp/ao status --json
rm -rf "$tmp"
```

## Adding new commands

Add a product command only when a daemon HTTP route owns the corresponding
mutation/read; the CLI must call that route rather than reimplementing daemon
behavior. Commands not yet exposed but with backend routes in place include
`ao events ...` (over the CDC/SSE endpoint) and CLI parity for PR/review
actions.

Do not port old in-process TypeScript CLI behavior that mixed command handling
with storage and runtime implementation details.

### Claiming workspace PRs

Workspace projects can claim a PR/MR on their root origin or any registered
child repository origin. Use the child's full PR/MR URL: numbers still resolve
against the root's canonical repository or origin, and a root without a remote
cannot resolve numbers. Check registered children with `ao project get <id> --json`.
Unregistered repositories are rejected even if a checkout has an additional Git
remote for them. `canonicalRepoURL` requires a valid root origin; it is not a
workspace child allowlist. Scratch projects cannot claim PRs.

For automatic attribution, workspace sessions recorded on a bare branch such as
`ao/ws-1` or `ao/ws-1-2` can use hyphen siblings (`ao/ws-1-fix` or
`ao/ws-1-2-fix`) in registered repositories. Keep the entire recorded branch,
including collision suffixes. Exact and stacked branches and `/root` slash
siblings remain supported. Matching prefers the most specific owner and leaves
ambiguous ownership for explicit claiming. Custom branches and single-repository
projects do not gain hyphen-sibling ownership.

### Claiming upstream PRs from a fork

The registered origin remains the checkout and push repository. An optional
`canonicalRepoURL` in project config explicitly authorizes one upstream repository
for PR claims. Git remotes, including a remote named `upstream`, never grant claim
permission automatically. Both identities must have the same provider and host;
claims match the entire namespace and repository, including GitLab subgroups.

For a project with no other config:

```bash
ao project set-config my-project \
  --canonical-repo-url https://github.com/my-org/my-repo
```

`set-config` flags change only the fields they name, so this also works for an
existing configured project. `--config-json` replaces the whole config; to use it,
read `ao project get my-project --json`, preserve its `project.config` fields, add
`canonicalRepoURL`, and submit the complete object. The same object is accepted
by `PUT /api/v1/projects/{id}/config` as `{"config": {...}}`.
Use an HTTPS repository URL, without a PR/MR suffix, credentials, query, or fragment.
Self-managed GitLab URLs and nested namespaces are supported. Explicit ports
are preserved and must match too; `gitlab.example.com:8443` is a different
authority from `gitlab.example.com`.

Both `ao session claim-pr 42` and `ao spawn --claim-pr 42` resolve numbers against
canonical when configured, otherwise origin. A full PR/MR URL may name either
identity. Unrelated repositories and different hosts/providers remain rejected.
Removing `canonicalRepoURL` restores origin-only claims. This does not unlink PRs
already claimed or move existing worktrees. Repository identity is read at claim
time, so existing sessions need no restart or duplicate project.

Migration 0126 adds an empty canonical identity to existing non-NULL config JSON
where absent, preserving all other settings and any explicit canonical value.
NULL configs retain their defaults. No Git discovery runs during migration, and
no earlier migration is modified. Downgrading preserves config data; older
versions do not support canonical claims and may drop this field when saving
project settings.
