# Ayo as an installed Windows app

Goal: "Ayo Setup.exe", install, open Ayo from the Start menu like any program. No PowerShell, Node, npm
or checkout needed to run it, and the same data as the daily run (`scripts/daily-ao`): projects, chats,
sessions, sign-ins, settings, Connect Mobile, the phone app at `/m/`. Nothing is copied, nothing is
lost, and agents keep running when the window closes or an update installs.

This is **phase 1**: analysis, the code that must be equal, the build, and the plans. Nothing has been
installed, started or changed on any machine. Everything marked "not proven" below needs the isolated
test in [Test it in isolation](#test-it-in-isolation).

## A. Installed app compared with the daily run

The daily run is `electron-forge start` (an unpackaged run) with `AO_DATA_DIR=~/.ao/data`,
`AO_RUN_FILE=~/.ao/running.json`, `AO_PORT=3001`, `AO_DEV_ELECTRON_DIR=~/.ao/electron`,
`AO_KEEP_DAEMON=1`. The installed app is a packaged run with none of those set.

| What | Daily run | Installed app | Result |
| --- | --- | --- | --- |
| Data dir | `~/.ao/data` (env) | `~/.ao/data` (default, `desktop-data-dir.ts`) | Same, no change |
| Electron profile (cookies, storage) | `~/.ao/electron` (env) | `~/.ao/electron` (pinned in `main.ts`) | Same, no change |
| Port | 3001 (env) | 3001 (default `DEFAULT_DAEMON_PORT`) | Same (the dev port 3002 only applies to unpackaged runs without `AO_PORT`) |
| Run file | `~/.ao/running.json` | `~/.ao/running.json` (`defaultRunFilePath`) | Same |
| Sign-ins, remotes, UI settings, phone pairing | files under `~/.ao` | same files | Same: read from the same place, nothing to migrate |
| WorkOS client id, redirect | no `VITE_*` (the daily scripts strip it), daemon built-in default; sign-in redirects are loopback URLs | same, as long as the installer is built without `VITE_WORKOS_CLIENT_ID` | Same. The installer workflow below sets none (the older `build-artifacts.yml` demands it; that is for the previous maker's release flow) |
| Remote host, phone listener, `/m/` | daemon behaviour, driven by the same settings files | same; the phone app is embedded in `ao.exe` | Same. Phone app embedded: checked in the built `ao.exe` |
| **Daemon lifetime** | `AO_KEEP_DAEMON=1`: the daemon outlives the window | **default: the daemon stops with the app** | **Different, fixed:** the installed Windows app now keeps the daemon by default (`keepDaemonByDefault`); an explicit `AO_KEEP_DAEMON=0` still opts out |
| **Where the daemon runs from** | a per-build folder in the checkout | `<install>\resources\daemon\ao.exe` | **Different, fixed.** The NSIS installer and uninstaller stop *every* process whose exe lives in the install folder (`allowOnlyOneInstallerInstance.nsh`: `FIND_PROCESS`/`KILL_PROCESS` match on the install path), and every session host is a copy of the daemon exe. An update or uninstall would kill all agents. The app now copies the daemon to `~/.ao/app-bin/<build>/daemon/ao.exe` (plus `browser-extension/` beside it) and runs it from there, like the daily run's per-build folders. Old builds are pruned, the three newest stay |
| `ao` on the user's PATH | `~/.ao/daily/bin/ao.exe`, refreshed by the daily scripts | nothing | **Different, fixed in code:** the app keeps `~/.ao/bin/ao.exe` equal to the running daemon. Adding that folder to the PATH is a switch-plan step (the app never edits the registry) |
| `ao` inside sessions | the daemon puts its own folder first on `PATH` | same mechanism | Same, now pointing at the staged copy |
| Before sign-in | a boot task runs the daily script with `-Boot`: daemon only, no window | nothing | **Different, fixed in code:** `agent-orchestrator.exe --daemon-only` starts the daemon without a window and exits; if a normal start arrives meanwhile it relaunches the app normally afterwards. The boot task has to point at it (switch plan, needs UAC once) |
| Sign-in start | a Startup shortcut that opens the window minimized | nothing | `agent-orchestrator.exe --start-minimized` opens the window minimized to the taskbar, like the daily autostart (built; the Startup shortcut itself is a plan step) |
| Scripts that expect the checkout | `start/update/rollback-daily-ao.ps1` | not used | The daily scripts now also recognise a daemon running from `~/.ao/app-bin` as "installed" (`Get-CurrentDaemon`), so the way back works |
| `app.isPackaged` differences | window title `Ayo (dev)`, DevTools and dev notification bounce, toast name registered in the registry by `windows-toast-identity.ts`, ACP runtime under `resources/acp-runtime-dev` | title `Ayo`, no DevTools, toast name comes from the Start menu shortcut's AppUserModelID (the installer sets it), ACP runtime `resources/acp-runtime` (in the installer) | Expected differences, no change |
| Updates | `update-daily-ao.ps1` pulls `main` | GitHub releases of the owner's repo, installed on the owner's click (see D); off until `WINDOWS_INSTALLER_BUILD` is set | Different, built |
| Windows Firewall | one prompt per new daemon path | same: each new `app-bin/<build>` path asks once | Same as today; only the phone over Wi-Fi is affected, the tunnel keeps working |

Not changed on purpose: the Electron fuses (`RunAsNode` off etc.) and the signing (unsigned build, SmartScreen
may ask once).

## B. The installer meets the old installed app

The old app (the previous maker's 0.15.3) has the same appId `dev.agent-orchestrator.desktop`, so
electron-builder gives it the same uninstall key (`HKCU\...\Uninstall\d06535a3-65f7-5495-a483-b4bc9f28c80a`)
and install key (`HKCU\Software\d06535a3-...`, `InstallLocation`, `KeepShortcuts`, `ShortcutName`).

Evidence is the NSIS template that ships with the pinned electron-builder
(`node_modules/app-builder-lib/templates/nsis`), plus the registry and folders on the owner's machine
(read only).

- **Upgrade in place.** The installer reads `InstallLocation` from that key and installs there (the folder is
  named `agent-orchestrator`, whatever the product is called). A fresh machine gets
  `%LOCALAPPDATA%\Programs\Ayo`. The folder page is switched off (`allowToChangeInstallationDirectory: false`):
  with it, the template appends the product name to the pre-filled folder and would nest Ayo inside the old
  folder.
- **Version order.** The installer has no downgrade check (no version comparison anywhere in the NSIS
  templates), so our 0.14.8 installs over 0.15.3 and the Apps list then shows 0.14.8. The only consequence
  is for the updater later: its `allowDowngrade` is off, so any release it should offer must be numbered above
  whatever is installed. Pick release numbers with that in mind; do not bump `package.json` just for this.
- **What runs first.** `uninstallOldVersion` copies the old uninstaller to a temp file and runs it as
  `/S /KEEP_APP_DATA /currentuser --updated _?=<install folder>`. With `--updated` no app data is deleted.
  The old uninstaller removes the old program files and shortcuts. It also stops every process that runs from
  the install folder; on the owner's machine none does (the daily run lives under `~/.ao/daily`).
- **Shortcuts.** For a manual run of `Ayo Setup` the template recreates the Start menu and desktop links. For
  updates (`--updated`) it only renames an existing link and never creates a missing one, and on a machine
  where the daily switch moved the old links away that would leave no Start menu entry. So
  `assets/windows/installer.nsh` creates the Start menu link when it is missing.
- **Leftovers, all harmless.** The previous maker's last downloaded installer in
  `%LOCALAPPDATA%\agent-orchestrator-updater\pending` (Ayo uses `ayo-updater`, so it is never read; delete it
  later if you like). `~/.ao/staged-update.json` (a notice of that update; only the updater reads it and the
  updater is not started). The old shortcuts that the daily switch saved under `~/.ao/daily/backup`.
  The boot task is not touched by the installer.
- **Uninstalling never deletes `~/.ao`.** The uninstaller removes the install folder, the shortcuts and the
  registry keys. Its only data deletion is the `--delete-app-data` flag, which removes the Roaming folders named
  after the app (`%APPDATA%\Ayo`, `...\agent-orchestrator`), never `~/.ao`; the app keeps nothing in Roaming
  because `userData` is pinned to `~/.ao/electron`. `deleteAppDataOnUninstall: false` and a test keep the
  installer config that way, and because the daemon runs from `~/.ao/app-bin`, an uninstall or update also
  stops no agent.

## C. Building the installer on Windows

```powershell
cd frontend
npm ci
(cd ..\packages\product-ui; npm ci)
npm run make        # premake builds the phone app + daemon, ACP runtime, browser extension, then NSIS
```

Needs Node 24 and the Go version in `backend/go.mod`. No AO variables must be set (they would point the
build at live data): strip `AO_*` first. Output: `frontend/out/make/Ayo-Setup-<version>.exe` (about 187 MiB,
unsigned) plus its `.blockmap`.

Checked on the built installer without running it: the NSIS archive lists `agent-orchestrator.exe`,
`resources\daemon\ao.exe`, `resources\acp-runtime\node\node.exe` and the Claude ACP adapter,
`resources\browser-extension\manifest.json`, `resources\app-update.yml` (owner `ayoebeb`, repo `agent-ayoeb`,
cache `ayo-updater`) and `app.asar`; the built `ao.exe` contains the phone app's files; `main.js` inside
`app.asar` carries the new code and none of the previous maker's addresses; the exe's file properties say Ayo.
Not proven: that the installer installs, that the app starts, and that sessions are adopted. That is the
isolated test.

## D. Updates: GitHub releases, installed on the owner's click

How it works once switched on:

1. A merge to `main` runs CI. When that CI run finishes **green**, `.github/workflows/windows-installer.yml`
   starts (`workflow_run`). It builds a release only if the app itself changed since the last release: docs,
   tests and CI-file changes alone never make one (`frontend/makers/release-feed.ts`, `isAppFile`). It also skips
   when a newer merge already sits on `main`.
2. It makes release `vX.Y.Z` with three files: `Ayo-Setup-X.Y.Z.exe` (the name has no spaces on purpose: GitHub
   and the updater rewrite spaces), `latest.yml` (the update file the app reads: version, file, size, sha512) and
   `sha256.txt`. The release is created hidden (draft) and made public only after every file is uploaded, so the
   app can never see a half-published release.
3. The installed Ayo checks the newest release of the repository baked into its `app-update.yml` when it starts and
   then every few hours, downloads it in the background (first run writes `~/.ao/update-settings.json` with
   automatic download on and no prompt; an existing file, such as an earlier "not now", is respected) and shows the
   existing "update ready" row and Settings button. The owner clicks, Ayo restarts into the new version.
4. **Nothing restarts by itself.** Install-on-quit is turned off for the installed app, so quitting never
   installs; the only installer start is the restart click (`quitAndInstallUpdate`). `AO_DISABLE_UPDATES=1` switches
   the check off.

Numbers, retention, permissions:

- **Versions only go up and beat 0.15.3.** The next version is one patch above the highest `vX.Y.Z` release,
  starting at `0.16.0`; the build refuses a number that would not beat `0.15.3` (the previous maker's build still
  installed). `package.json` stays `0.14.8` in the repository: the workflow sets the version in the build only.
- **Going back stays possible.** The newest 5 releases are kept (`KEEP_RELEASES` in the workflow); older ones and their
  tags are removed. Only tags of the form `vX.Y.Z` are ever counted or removed. Going back = download an older
  `Ayo-Setup-X.Y.Z.exe` and run it (the installer has no downgrade check); the updater itself never downgrades.
- **Agents keep running during an update.** The installer replaces only the install folder; the daemon and every
  session host run from `~/.ao/app-bin/<build>/`. On the restart click the app quits with agents preserved. The new
  version stages its own daemon copy; if the running daemon is a staged copy of an older build, the new app replaces
  it by the same graceful shutdown the daily scripts use (sessions detach and are adopted again). Not proven end to end
  (see the isolated test).
- **Least permissions, no secrets.** The workflow starts with no permissions. `plan` and `build` only read; `build`
  has no token at all. Only `release` can write (create and remove releases). No repository secret is used, no secret is
  baked into the installer, and the build fails if a GitHub token pattern is found in the packaged app. The one token
  is the run's own and is masked in logs.
- **One switch.** Every job depends on the repository variable `WINDOWS_INSTALLER_BUILD` being `true`. It does not
  exist, so nothing builds, tags or publishes. After switching it on, the next green merge that changes the app
  releases; to release right away, re-run the latest CI run on `main`.
- **Only the owner's feed.** The baked feed is built by `makers/update-feed.ts` from `AO_RELEASE_REPO` (the
  repository the workflow runs in) with its own download cache folder `ayo-updater`;
  `makers/update-feed.test.ts` proves no address of the previous maker is left.

Proof (all local, nothing published): `makers/release-feed.test.ts` runs the **real** `GitHubProvider` of
`electron-updater` (the code the installed app uses) against a fake GitHub on localhost and shows that an installed
0.15.3 or 0.16.0 is offered 0.16.1, that the installer address is that repository's download address, that its sha512
and size match, and that the same or an older version is never offered. `makers/windows-installer-workflow.test.ts`
pins the workflow rules above. Not proven here: a real run of the workflow on GitHub and a real download and install.

## E. Switch plan and way back

Both run only with the owner's go, at a quiet moment, by the orchestrator. Every step is reversible.

### One script: `scripts/windows-installer/switch-to-installed.ps1`

Ayo closes halfway through the switch, and nobody can type steps then, so the plan below is one script (PowerShell 7.4,
Dutch messages like the daily scripts). It reuses `scripts/daily-ao/daily-ao-common.ps1` (daemon, sessions, tasks, PATH and
notice helpers) and starts the daily run again with the same `start-daily-ao.ps1` the shortcuts use; nothing is copied.
`rollback-to-installed-ao.ps1` could not simply become it: that one goes back to the OLD installed app and never installs, verifies or
detaches. It stays as it is.

```powershell
# What it would do. Changes nothing, writes nothing (it does run check-switch.ps1, which only reads).
pwsh -NoProfile -File scripts\windows-installer\switch-to-installed.ps1 -Version 0.16.0 -WhatIf
# The switch. Downloads Ayo-Setup-0.16.0.exe + sha256.txt from the GitHub release, or use -InstallerPath <file> -Sha256 <hash> -Version <x.y.z>.
pwsh -NoProfile -File scripts\windows-installer\switch-to-installed.ps1 -Version 0.16.0 -Yes
# Later, on purpose: installed app -> daily run.
pwsh -NoProfile -File scripts\windows-installer\switch-to-installed.ps1 -SwitchBack -Yes
```

- **Before anything changes** (the part you start): get the installer and check its sha256; run `check-switch.ps1` and stop on
  anything but `READY`; list the sessions that are in the middle of a turn; then everything that needs permission, first:
  the boot task is pointed at `agent-orchestrator.exe --daemon-only` (one UAC prompt, only if Windows asks; for a boot task that
  an administrator made it works from the copy the daily switch kept). Refused or failed = nothing changed, exit code 2.
- **Detached**: the rest runs in a separate process started by a one-off scheduled task, so it keeps going when the window and the
  daemon stop. It waits up to `-WaitIdleMinutes` (10) for sessions that are mid-turn, then goes on: agents are separate processes and
  keep running. Then back up, stop the update watcher, the daily window and the daily daemon (`POST /shutdown`), move
  `Ayo (daily) autostart.lnk` to the backup, install silently, start Ayo and verify: daemon from `~/.ao/app-bin`, owner
  `persistent`, phone app at `/m/`, `~/.ao/bin/ao.exe`, and every live session id from before.
- **Any failed check goes back by itself** (exit code 4): the installed Ayo is stopped, the Startup link, PATH, autostart link, daily
  state and boot task are put back from the backup, `start-daily-ao.ps1` starts the daily run, and the same session check runs.
- **After success**: Startup shortcut `Ayo.lnk` (`--start-minimized`), the boot task, `~/.ao/bin` first on the user PATH, and the daily
  state switched off so the daily watcher, autostart and boot start do nothing by themselves.
- A small Windows notice at the start and at the end ("Gelukt: ..." / "Teruggezet: ..."), a log in `~/.ao/installer/logs`, the outcome in
  `~/.ao/installer/last-result.json` (exit codes: 0 done, 2 permission refused, 3 not ready, 4 at the daily run, 5 the way back did not finish).
- Never `ao stop`, never kills agents, never touches `~/.ao/data`, never deletes the daily checkout, no recursive delete.
- `-Wait` keeps the first process in the foreground until the result is there. `-TestFault` exists only for the runner test and
  refuses to work anywhere but GitHub Actions.

The numbered plans below are what the script does, step by step, and what to do by hand if it is ever not available.

### Switch (daily run to installed app)

1. **Read-only check.** `pwsh -NoProfile -File scripts\windows-installer\check-switch.ps1 -InstallerPath "<path to Ayo Setup.exe>"`.
   Changes nothing. It must end with `READY`; it shows the daemon, the live session count, boot tasks, the
   installed app and what the installer would stop. Write the session count down.
2. **Back up** (new folder `~/.ao/installer/backup`): copy `~/.ao/daily/state.json`, export the boot task's XML
   (the daily state also keeps the original), copy the Startup shortcut, save the user PATH value, and save the
   ids of the live sessions (`GET http://127.0.0.1:3001/api/v1/sessions?includeTerminated=false`).
3. **Stop what would reopen the daily window.** Stop the update watcher (the pid in `state.json` as
   `watcherPid`), close the daily window (tray, Quit; the daemon is persistent and keeps every agent running),
   move `Ayo (daily) autostart.lnk` to the backup folder.
4. **Stop the daily daemon gracefully, agents detach.** `POST http://127.0.0.1:3001/shutdown` (the call the daily
   scripts use; never `ao stop`), wait until its pid is gone.
5. **Install.** `& "<path>\Ayo-Setup-0.14.8.exe" /S /currentuser` and wait for exit code 0. Silent and per-user, it
   does not start the app. Nothing runs from the install folder, so the installer stops nothing.
6. **Start.** Open Ayo from the Start menu (or `agent-orchestrator.exe` in the install folder). It copies the
   daemon to `~/.ao/app-bin/<build>`, starts it on the same data and adopts the sessions.
7. **Verify.** `/healthz` shows `executablePath` under `~/.ao/app-bin`, `owner` is `persistent` in `running.json`;
   the live session ids equal the saved ones; the window title is `Ayo`; the phone app opens at `/m/` through
   Connect Mobile; `~/.ao/bin/ao.exe` exists and `ao version` answers. If any of this fails, do the way back.
8. **Make it permanent**, each as its own reversible change: a Startup shortcut `Ayo` for sign-in whose target is `agent-orchestrator.exe --start-minimized`; the boot task's
   action pointed at `conhost.exe --headless "<install folder>\agent-orchestrator.exe" --daemon-only` (one UAC
   prompt, the same task helper the daily switch uses; trigger, account and stored password stay); the user PATH with
   `~/.ao/bin` in front of `~/.ao/daily/bin`.
9. The daily checkout and scripts stay where they are. They are the way back.

### Way back (installed app to daily run)

1. **Read-only check.** `pwsh -NoProfile -File scripts\windows-installer\check-switch.ps1 -Direction ToDaily`.
2. Save the live session ids again.
3. Quit the installed app from the tray (the daemon and agents keep running), then `POST /shutdown` to the daemon as above.
4. Put back from the backup: the boot task's XML (UAC once), `Ayo (daily) autostart.lnk`, the user PATH. Move the
   installed app's Startup shortcut to the backup folder.
5. `pwsh -File "$HOME\.ao\daily\scripts\start-daily-ao.ps1"`. It starts the watcher and the daily window and adopts
   the sessions.
6. Verify the same way as step 7 above, with the daily daemon path.
7. Optional: uninstall Ayo from Windows Apps. It removes the program only, never `~/.ao`.

Do not alternate between the two while the daily run moves ahead: database migrations only go forward, and an
older installed build cannot read a database a newer one migrated. After the switch, stop the daily run for good
or rebuild the installer from the same commit before switching back to the installed app.

## Automated test on a throwaway runner

`.github/workflows/windows-installer-e2e.yml` is called by the `installer` job of CI (`ci.yml`) when
`scripts/ci-lanes.mjs` picks its lane. It never runs on the owner's computer: `scripts/windows-installer/e2e/run.ps1`
refuses to run outside GitHub Actions. When it runs:

- on a pull request that is ready for review, never a draft, once per head commit, and only when a file changed that can
  break installing, updating, starting the daemon or the switch (`INSTALLER` and `SWITCH` in `scripts/ci-lanes.mjs`:
  `frontend/src/main.ts`, `forge.config.ts`, the update and daemon files of `frontend/src/main`, `makers/maker-nsis.ts`,
  `assets/windows`, the build scripts that make the packaged daemon, `backend/cmd/ao`, `backend/internal/daemon`, `backend/internal/agentlaunch`,
  the httpd server wiring, `backend/go.mod`, `scripts/windows-installer`, `scripts/daily-ao`);
- on a push to main when such a file changed and no PR run proved it, so a commit whose installer files changed is never
  released without a green installer test (the release workflow starts only after a green CI run on main);
- every week, in full, in the weekly CI run; and by hand (Run workflow), or with the `ci:installer` label on a PR.

The install, update and uninstall test and the switch script test are separate lanes: a change to only the switch script, the
daily scripts or their own test starts only the switch test, which needs no build of the commit.

One installer of the commit is built (stamped one patch above the latest published release, so the updater offers it). The
old version of the update is the latest published installer itself, checked against its `sha256.txt`, so the update that runs
is the real one: published release to this commit. The old-app stand-in (stamped 0.15.3 with the previous maker's product
name) is built once and cached; bump `LEGACY_STANDIN_REVISION` in the workflow to throw the cache away. Then one Windows
runner, within 30 minutes, with a `~/.ao` filled with invented projects, sessions and sentinel files:

1. install the old build, then Ayo over it: same folder, not nested, Start menu link;
2. start Ayo: window stays up, daemon on port 3001 from `~/.ao/app-bin`, invented data visible, `/m/` served;
3. start a long session through the daemon, close the window (daemon and session live on), open again (same session, same processes);
4. real update through the updater against a local fake release feed: it asks first, installs only on the click, the
   session keeps running, the daemon ends on the new build;
5. `--daemon-only` without a window, then a normal start that finds the same session still running, then `--start-minimized`;
6. uninstall: program gone, `~/.ao` unchanged (file list and SHA-256 of every file);
7. the installer of this commit over the old stand-in on the same `~/.ao`, then start it (step 1 used the released installer, so
   this is what tests a change to the installer itself).

What the runs found and fixed (all visible in the history of PR 111):

- The update installer stopped on its "Who should this be installed for?" page and then on "Completing Ayo Setup", so the
  Restart button left a wizard open and the app never came back. The installer is now always per-user
  (`customInstallMode`), and the update runs without its wizard and starts Ayo again.
- A new launch of the app replaces the daemon of the earlier launch gracefully (the same build, new process; sessions detach
  and are adopted again), also after `--daemon-only`. This is how the daily run behaves today. The test therefore checks
  that the session and its processes survive, not that the daemon process id stays the same.
- Phone app: `/m/` is served by the Connect Mobile listener (switched on with `enable-lan-only`), not by port 3001.
- The daemon has no test agent in a shipped build, so the run uses `aider` with a stand-in program (`stub-agent.go`) and an invented key.
A second job in the same workflow, `switch`, runs `scripts/windows-installer/e2e/switch.ps1` on its own runner against a simulated
daily run with invented data (a daemon with two sessions, a stand-in window and update watcher, a Startup autostart link, a boot-style
scheduled task and a daily state): a wrong sha256 stops before any change; a refused permission changes nothing; a forced failure after
the real install goes back by itself; success; and `-SwitchBack`. Each one checks that the very same session processes keep running and
that the task, the PATH and the Startup folder are back exactly as they were.

Each step prints PASS or FAIL; the job summary shows the table; logs, and on a failure a screenshot and the state of
`~/.ao`, are uploaded as the `installer-e2e-logs` artifact.

## Test it in isolation (by hand)

The installer shares the real app's registry key (same appId), so install it **only in a throwaway Windows
(Windows Sandbox, a VM or another user account)**, never on the owner's account. There: install the old
0.15.3 first if possible, then `Ayo Setup`, and check: in-place folder, Start menu link, no nested folder, the
app opens with a pre-seeded `~/.ao` copy, the daemon runs from `~/.ao/app-bin`, closing the window keeps it,
`Ayo Setup` run again (an update) stops no agent, uninstall leaves `~/.ao` whole, `--daemon-only` starts a daemon
without a window and a normal start afterwards attaches to it.

To test updates there without touching the real repository, build two installers with different versions
(`npm pkg set version=0.16.1` then `npm run make`, again with `0.16.2`; bake a test repository with
`AO_RELEASE_REPO=<owner>/<repo>`), publish them as releases in a **private test repository** with a `latest.yml`
(`node frontend/makers/release-feed.ts latest-yml <installer> <version> latest.yml`), install the older one, and
check: "update ready" shows up without any restart, the app keeps running and no agent stops, the restart click installs
and reopens, the agents are still the same sessions afterwards, and the daemon now runs from the new
`~/.ao/app-bin/<build>/`.

