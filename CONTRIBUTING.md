# Contributing

Regular contributions can lead to a conversation about joining the team.

New contributors should start with bug fixes. Pick an available issue labelled
`bug`, comment to claim it, and open a PR linked to that issue.
Feature work needs core-team approval before you start.

Bug reports, docs, tests, and help investigating issues are welcome too.

[![Discord](https://img.shields.io/badge/Discord-join%20the%20community-5865F2?style=for-the-badge&logo=discord&logoColor=white&logoSize=auto)](https://discord.com/invite/UZv7JjxbwG)

Use Discord for questions and the weekly contributor call.

## Ways to contribute

| Type             | Examples                                       |
| ---------------- | ---------------------------------------------- |
| Code             | Bug fixes; feature work after core-team approval |
| Docs             | README, `docs/`, architecture notes            |
| Triage           | Repro bugs, tighten reports, label suggestions |
| Examples / tests | Recipes, edge cases, flaky-test hunts          |

## Quick start

1. Read [AGENTS.md](AGENTS.md) for setup, commands, and PR requirements.
2. Pick an unclaimed `bug` from [open issues](https://github.com/OrchestratorInc/agent-orchestrator/issues). Check assignees, comments, and linked PRs first.
3. Comment `I'd like to work on this` before starting.
4. Open a PR with `Fixes #123` and describe how you checked the change.
5. Address review feedback. Maintainers review and merge when the required checks pass.

If an issue is waiting for a core-team decision, ask before starting work.

Need the product/run overview first? Start with [README.md](README.md),
[docs/architecture.md](docs/architecture.md), and
[docs/development.md](docs/development.md).

Two onboarding notes matter on current `main`:

- On fresh Linux setups, prefer `cd frontend && npm run package` unless you have also installed distro packaging tools such as `rpm`/`rpmbuild` for `npm run make`.
- Mobile companion app docs are still being filled in. Do not assume `packages/mobile/README.md` is a complete headless setup guide on this branch.

### Bugs and features

Use the [GitHub issue forms](https://github.com/OrchestratorInc/agent-orchestrator/issues/new/choose) for bugs and feature requests.

Before working on a feature, comment `Can I work on this?` on its issue and
wait for core-team approval there. Feature PRs wait for approval before review.
A maintainer removes `needs-discussion` after approving the feature.

If an issue is misclassified, share its link on
[Discord](https://discord.com/invite/UZv7JjxbwG).

For bugs, only a description is required. Write a short, concrete report in your own words: what you did and what went wrong. When available, add what you expected, steps to reproduce, how often it happens, AO version and OS, or screenshots/a recording. You can report an intermittent bug even if you cannot reproduce it reliably.

Search existing issues when possible; add your observations to a matching issue. Submit from your own GitHub account so maintainers can follow up with the person who experienced the problem. Please don't ask AO Bot to file reports on your behalf.

Agent assistance is welcome. We recommend asking your local coding agent to use the [bug-triage skill](.agents/skills/bug-triage/SKILL.md) to ask useful follow-up questions and gather supporting evidence. The issue body should contain only observations you supplied, without invented steps, impact, or root-cause claims. Keep agent-collected logs, relevant database excerpts, and analysis in separate, clearly labeled attachments; remove secrets and unrelated personal data before sharing. Evidence and screenshots are optional, and can be added later.

For example, ask your local agent:

```text
Use .agents/skills/bug-triage/SKILL.md to help with this bug: <what I observed>.
Ask about missing details that would help, draft a concise report using only
what I tell you, and collect relevant evidence separately for me to attach.
```

Review the draft and attachments before submitting. A clear observation is useful on its own; no diagnosis or proposed fix is needed.

### Pull requests

New PRs are prefilled from [`.github/pull_request_template.md`](.github/pull_request_template.md).
Also follow **PR hygiene** in [AGENTS.md](AGENTS.md): branch from `main`, one issue per PR, conventional commits, explain intentional omissions, and keep CI green for the area you touched.

### CI lanes

`.github/workflows/ci.yml` runs on every PR. Its `changes` job reads the PR's
files and starts only the lanes those files can affect; the rules live in
`scripts/ci-lanes.mjs`. `ci-ok` passes when every lane that started passes, so
it is the one check to watch. A change to `ci.yml`, a composite action or the lane
rules starts every Linux lane; a change to another workflow starts the lanes that
workflow implements and the vitest files that read workflow files. A push to
`main` runs every Linux lane in full, apart from the two cases below. A newer push to `main` cancels the run for the one before it,
so a batch of quick merges only finishes the last run.

A push whose files are all docs, root Markdown, `scripts/`, non-workflow files
under `.github/` or `packages/mobile/`
runs just the lanes those start, if the run on the commit it builds on finished
green. Any other path, even one no lane rule matches, runs everything.

A push that is the merge of one PR whose head commit had a real green CI run
(its lane jobs ran; a draft run also ends green but starts none, so it never
counts) runs only the two Windows jobs a PR never runs, and only for the lane its
files touch: Go `windows-workspace` and CLI E2E native on `windows-latest`. A workflow or lane-rule change, no PR,
several commits in the push, or any failed lookup runs everything.

A PR or a push starts the native macOS jobs only when macOS paths change (or a
maintainer adds `ci:macos`), or, for a push, when its changed files cannot be read.
A workflow change or a lane-rule change does not start them. A weekly run (Monday)
runs every lane in full, with macOS and the Windows installer jobs, unless `main`
has not moved since the last green weekly run.

The Windows installer jobs (`installer` and `switch` lanes: build, install, update
and uninstall on a clean runner, and the switch script) start on a ready PR only
when a file changed that can break installing, updating, the daemon start or the
switch; a draft never starts them. See `docs/windows-installer.md`. Add the
`ci:installer` label to run them for any other PR. A push to `main` runs them when
such a file changed and no PR run proved it, and the release workflow starts only
after a green run, so such a commit is never released untested.

A PR that changes only docs or `frontend/docs/` starts no lane. A PR that changes
only a release note (`frontend/release-notes/`) runs typecheck and the one vitest file
that reads the notes. A PR that changes only unit tests
(`*.test.ts`, `*.test.tsx`, `*.test.mjs`) starts typecheck and the related vitest
files, not the Playwright renderer smoke or the Electron boundary job; Go tests
start the Go lane, and the CLI E2E lane only for `backend/internal/cli/` tests.

On a PR, vitest runs the tests related to the changed frontend files plus the
files listed in `frontend/scripts/ci-vitest-always-run.txt`. Add a test to that
list when it reads source files from disk instead of importing them.

Draft and stacked PRs run no lanes. Marking a PR ready, or retargeting a stacked
PR to `main`, starts them. Editing a PR's title or body starts nothing. A PR
from a fork that targets another branch fails `ci-ok`: target `main` and push
again.

### Native CI coverage

Ready PRs targeting `main` run the Linux suites. Ask a maintainer to add
`ci:macos` for macOS helpers, updater or packaging changes, or `ci:full` for
Windows paths, process handling, or other cross-platform changes. `ci:full`
also enables the frontend macOS jobs. Changes to the macOS helpers under
`frontend/native/`, their build scripts, or the DMG assets start the macOS jobs
without a label.

Label changes alone do not restart CI. CI reads the labels when it runs, so
push again or re-run the latest CI run after changing them. Main pushes retain
full Windows coverage; macOS is as described above.

### Weekly contributor call

The weekly contributor call is open to everyone. Share your work, discuss PRs,
and suggest features. The time and link are shared on Discord.

## Code of Conduct

Be respectful, constructive, and assume good intent. Report problems to maintainers via Discord DM.

Thanks for making agent-orchestrator better for the next person who shows up.
