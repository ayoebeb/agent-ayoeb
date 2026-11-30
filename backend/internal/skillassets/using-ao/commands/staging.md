# `ao staging`

Staging is the project orchestrator's worktree on a local `ao/staging` branch
that is never pushed. All work comes together there, servers run there, and the
person tests there before anything counts as done. Only the orchestrator and the
person change it (`status` is open to everyone); a worker reports done and asks
for testing instead of starting a server.

`sync`, `start` and `stop` need a credential: the orchestrator session's own, or
the one held by a terminal tab you opened in the Orchestrator desktop app on this
computer, for any session of the project. Everything else is refused, including a
terminal outside Orchestrator and a tab opened before the daemon last started.
`sync` needs Git 2.38 or newer.

| Command | What it does |
|---|---|
| `ao staging sync [--worker <session>]... [--pr <n>]...` | Update staging from the default branch and merge the workers' commits or PR heads |
| `ao staging sync --fresh ...` | Rebuild staging from the default branch, dropping earlier merges |
| `ao staging start [config]` | Run a `.ao/launch.json` configuration from the staging worktree |
| `ao staging stop` | Stop the staging server |
| `ao staging status` | What staging holds, and the server state and URL |

All of them take `-p / --project` and `--json`.

- A conflict leaves staging unchanged and names the worker or PR and the files.
  It is never resolved automatically: ask the owning worker to merge the default
  branch and resolve it, then sync again.
- Only committed work is merged. Ignored files in the staging worktree are never
  overwritten; a sync that would overwrite one is refused.
- `start` needs a synced staging branch. The server shows in Live, labelled
  Staging, with a terminal and Stop/Restart; an app target also opens in the
  orchestrator's Browser. One staging server runs per project.
- Dependencies are installed in the staging worktree like in any fresh checkout.
