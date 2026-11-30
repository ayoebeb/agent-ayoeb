# `ao staging`

Staging is the project orchestrator's worktree on a local `ao/staging` branch
that is never pushed. All work comes together there, servers run there, and the
person tests there before anything counts as done.

**Only the project's orchestrator runs `sync`, `start` and `stop`.** They are
refused everywhere else, including a worker's shell, a terminal tab in the app
and a terminal outside Orchestrator: ask the orchestrator. `ao staging status`
works anywhere, and Live in the app can stop or restart the staging server.

The orchestrator's own terminal and messages to it are part of its trust:
whoever can type into that terminal or `ao send` to the orchestrator can direct
staging through it.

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
- `start`, and Restart in Live, need every repository of the staging worktree on
  the staging branch; a server that is not is not labelled Staging. The server shows in Live, labelled
  Staging, with a terminal and Stop/Restart; an app target also opens in the
  orchestrator's Browser. One staging server runs per project.
- Dependencies are installed in the staging worktree like in any fresh checkout.
