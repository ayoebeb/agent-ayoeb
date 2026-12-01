/**
 * Notification signal policy for the main process.
 *
 * The renderer forwards every `notification_created` event to `notifications:show`,
 * so the type reaching main is always one defined by
 * `backend/internal/domain/notification.go`. These helpers keep the decision of
 * "toast vs. active attention signal" in one typed, testable place rather than as
 * hardcoded string literals scattered through the IPC handler.
 */

/** The notification types defined by `backend/internal/domain/notification.go`. */
export type NotificationType =
	| "needs_input"
	| "ready_to_merge"
	| "pr_merged"
	| "pr_closed_unmerged"
	| "orchestrator_waiting"
	| "autopilot_parked"
	| "low_disk";

/**
 * A project orchestrator waiting for the user: the user's main contact, whose
 * unseen question stalls every worker behind it. It is the one type that is
 * louder than the rest (see {@link lookingAtNotification}, {@link soundEnabledFor}).
 */
export const ORCHESTRATOR_WAITING_TYPE: NotificationType = "orchestrator_waiting";

/**
 * Whether to fire the Windows/Linux taskbar flash. Restricted to the
 * actionable types: a merged or closed PR is worth a toast, but should not
 * demand attention as insistently as an agent blocked waiting on the user.
 *
 * The macOS dock bounce is deliberately NOT gated by this allowlist — every
 * notification bounces there, with urgency carried by {@link dockBounceType}.
 */
const ATTENTION_TYPES: ReadonlySet<string> = new Set<NotificationType>([
	"needs_input",
	"ready_to_merge",
	ORCHESTRATOR_WAITING_TYPE,
	// Autopilot parked an item it must not do alone: it needs the user, like a blocked agent.
	"autopilot_parked",
	// The disk is nearly full and AO stopped creating worktrees.
	"low_disk",
]);

/**
 * Whether the user is already looking at what this notification is about, so
 * the toast and flash would only repeat what is on screen.
 *
 * Usually a focused window counts: the user is in the app. An orchestrator
 * waiting is the exception. A focused window can be showing anything, and the
 * question is in one conversation, so only the renderer's own report that this
 * conversation is on screen (`watched`) counts. Otherwise the user is in the
 * app, looking at something else, and must still be told.
 */
export function lookingAtNotification(
	type: string | undefined,
	state: { windowFocused: boolean; watched: boolean | undefined },
): boolean {
	if (type === ORCHESTRATOR_WAITING_TYPE) return state.watched === true;
	return state.windowFocused || state.watched === true;
}

/**
 * The sound preference that governs this type. An orchestrator waiting has its
 * own switch, so turning off the general sound notifications does not mute the
 * user's most important link.
 */
export function soundEnabledFor(
	type: string | undefined,
	preferences: { general: boolean; orchestratorWaiting: boolean },
): boolean {
	return type === ORCHESTRATOR_WAITING_TYPE ? preferences.orchestratorWaiting : preferences.general;
}

/** Whether this notification type should flash the Windows/Linux taskbar. */
export function shouldSignalAttention(type: string | undefined): boolean {
	return type !== undefined && ATTENTION_TYPES.has(type);
}

/**
 * Whether a new macOS dock bounce should replace the pending one. A pending
 * "critical" bounce (agent blocked on the user) is never replaced: a later
 * informational notification must not downgrade it to a one-shot bounce, or
 * the blocked-agent signal would stop lasting until the user returns.
 */
export function shouldReplaceBounce(pending: { critical: boolean } | null): boolean {
	return pending === null || !pending.critical;
}

/**
 * Whether to fire an OS toast. Deliberately independent of the type list: every
 * backend notification type gets a toast, so adding a new type in
 * `notification.go` can never silently drop its toast (the bug this replaced).
 */
export function shouldToast(notification: { title?: string }, isSupported: boolean): boolean {
	return Boolean(notification.title) && isSupported;
}

/**
 * Platforms where Electron's Notification honours `silent`. The macOS
 * (cocoa_notification.mm) and Windows (windows_toast_notification.cc)
 * presenters read it; the Linux libnotify presenter never does and sends no
 * freedesktop `suppress-sound` hint, so on Linux the daemon alone decides
 * whether a toast chimes (Electron 33.4.11). The "Sound notifications"
 * preference therefore promises control over AO-owned audio everywhere, and
 * over the OS chime only where this returns true.
 */
export function osToastChimeControllable(platform: NodeJS.Platform): boolean {
	return platform === "darwin" || platform === "win32";
}

/**
 * The `silent` value for the OS toast, or `undefined` where the platform
 * ignores it (see osToastChimeControllable) so the call site cannot read a
 * muted toast into a value the presenter drops on the floor.
 *
 * Where it is honoured, two reasons mute: the user turned sound notifications
 * off (the preference has to silence every chime, not just ours), or AO is
 * about to play its own sound and must not layer the system chime on top of
 * it. Otherwise (sound on, informational type) the toast keeps its native
 * chime, which is the only sound that type gets.
 */
export function toastSilent(
	platform: NodeJS.Platform,
	soundNotificationsEnabled: boolean,
	playsSound: boolean,
): boolean | undefined {
	if (!osToastChimeControllable(platform)) return undefined;
	return !soundNotificationsEnabled || playsSound;
}

/**
 * macOS dock bounce style. A blocked agent waiting on the user keeps bouncing
 * until the app is activated ("critical"); anything else bounces once
 * ("informational"). This is where urgency lives, so every notification can
 * signal without a merged PR nagging as insistently as a blocked agent.
 */
export function dockBounceType(type: string | undefined): "critical" | "informational" {
	return type === "needs_input" || type === ORCHESTRATOR_WAITING_TYPE || type === "autopilot_parked" ? "critical" : "informational";
}
