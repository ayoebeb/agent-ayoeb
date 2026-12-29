/**
 * Whether the user opted the app's own daemon out of the app-lifetime link via
 * the AO_KEEP_DAEMON env var. When set to an explicit truthy value ("1",
 * "true", "yes", "on"), the app spawns the daemon but does NOT hold the
 * supervisor link, so the daemon survives the window closing and stops only on
 * an explicit `ao stop`. Any other value — including conventional falsy ones
 * like "0"/"false"/"off"/"no" and unrecognized strings — is treated as unset, so
 * the default desktop behavior holds: the daemon self-stops shortly after the
 * app quits. An allowlist (rather than "anything but 0/false") keeps "off"/"no"
 * from unexpectedly retaining the daemon.
 */
export function keepDaemonAlive(env: { AO_KEEP_DAEMON?: string }): boolean {
	const raw = env.AO_KEEP_DAEMON?.trim().toLowerCase();
	return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * Whether a build keeps its daemon alive when no AO_KEEP_DAEMON is set. The
 * installed Windows app does, like the daily run (which sets AO_KEEP_DAEMON=1):
 * a Start menu shortcut cannot carry an environment variable, and agents must
 * outlive the window and an update. Every other build keeps the old default.
 */
export function keepDaemonByDefault(platform: NodeJS.Platform, isPackaged: boolean): boolean {
	return platform === "win32" && isPackaged;
}

/**
 * keepDaemonAlive with a per-build default. An explicit truthy value keeps the
 * daemon, an explicit "0"/"false"/"off"/"no" stops it with the app, and anything
 * else (unset, empty, unrecognized) falls back to `defaultKeep`.
 */
export function resolveKeepDaemon(env: { AO_KEEP_DAEMON?: string }, defaultKeep: boolean): boolean {
	if (keepDaemonAlive(env)) return true;
	const raw = env.AO_KEEP_DAEMON?.trim().toLowerCase();
	if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
	return defaultKeep;
}

/**
 * Whether the app should hold a supervisor link to a daemon it ATTACHED to
 * (did not spawn). The decision is read from the daemon's durable owner record
 * in running.json — NOT the current Electron process env, which can differ
 * across launches (a cross-launch regression: a daemon spawned keep-alive must
 * stay unlinked even when the app is later reopened without AO_KEEP_DAEMON).
 * Only a normal app-owned daemon ("app") is linked; a keep-alive daemon
 * ("persistent") and headless `ao start` daemons (owner unset/empty) stay
 * persistent across app quit.
 */
export function shouldLinkOnAttach(owner: string | undefined): boolean {
	return owner === "app";
}
