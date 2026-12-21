# Telemetry

Orchestrator.inc sends no product telemetry and no crash reports to any outside service. There is no PostHog or Sentry client in the desktop app, the daemon, or the mobile app, and no account or install ID is attached to anything that leaves your machine.

## What stays on your machine

- **Usage page.** The numbers the app shows (messages, cost, sessions, pull requests) are read from the local database in your data folder (`~/.ao`). They are never uploaded.
- **Local event log.** The daemon keeps a short-lived local table of operational events (for example HTTP 5xx and daemon start) for debugging. It is pruned automatically, controlled by `AO_TELEMETRY_RETENTION` (a Go duration such as `720h`, or a number of days; default 30 days), and is off unless you set `AO_TELEMETRY_EVENTS=on`.
- **Logs.** The app and the daemon write logs to the local logs folder. They are only read by you. If you choose to attach logs to a bug report, you do that yourself.

## Settings

| Variable | Effect |
| --- | --- |
| `AO_TELEMETRY_EVENTS` | `on` or `off` (default off). Turns the local event log on or off. |
| `AO_TELEMETRY_METRICS` | `on` or `off` (default off). Local runtime metrics. |
| `AO_TELEMETRY_DISABLED_EVENTS` | Comma separated event names or `prefix.*` patterns that are not recorded. |
| `AO_TELEMETRY_RETENTION` | How long local events are kept. |
