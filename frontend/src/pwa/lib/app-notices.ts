// What the app tells you about itself, as logic only (no looks): this phone has no
// connection, or a new version of the app is ready. A screen decides how to show
// it; `useAppNotice` is the one hook to read. Nothing here reloads the page by itself.

import { useCallback, useState, useSyncExternalStore } from "react";

type Listener = () => void;

// --- This phone has no connection -------------------------------------------------

function subscribeOnline(listener: Listener): () => void {
	window.addEventListener("online", listener);
	window.addEventListener("offline", listener);
	return () => {
		window.removeEventListener("online", listener);
		window.removeEventListener("offline", listener);
	};
}

/** False while the phone itself reports no connection (not the same as the PC not answering). */
export function usePhoneOnline(): boolean {
	return useSyncExternalStore(subscribeOnline, () => navigator.onLine !== false, () => true);
}

// --- A new version is ready -----------------------------------------------------

let updateReady = false;
const updateListeners = new Set<Listener>();

/** Called when a new service worker has taken over: the page in front of you is still the old one. */
export function announceUpdate(): void {
	if (updateReady) return;
	updateReady = true;
	for (const listener of updateListeners) listener();
}

/** Test helper: forget an announced update. */
export function resetUpdateNotice(): void {
	updateReady = false;
	for (const listener of updateListeners) listener();
}

export function useUpdateReady(): boolean {
	return useSyncExternalStore(
		(listener) => {
			updateListeners.add(listener);
			return () => updateListeners.delete(listener);
		},
		() => updateReady,
		() => false,
	);
}

/**
 * Tells `onUpdate` when a newer service worker takes over a page that already had one.
 * The very first install (no controller yet) is not an update. The page is never reloaded here.
 */
export function watchServiceWorkerUpdate(container: Pick<ServiceWorkerContainer, "controller" | "addEventListener" | "removeEventListener">, onUpdate: () => void): () => void {
	let hadController = container.controller != null;
	const onChange = () => {
		if (hadController) onUpdate();
		hadController = true;
	};
	container.addEventListener("controllerchange", onChange);
	return () => container.removeEventListener("controllerchange", onChange);
}

// --- The one thing to say ---------------------------------------------------------

export type AppNotice =
	| { kind: "offline" }
	| { kind: "update"; reload: () => void; later: () => void };

/** The notice to show now, or null: no connection comes before a new version. Whatever draws it only reads this. */
export function useAppNotice(): AppNotice | null {
	const phoneOnline = usePhoneOnline();
	const updateReady = useUpdateReady();
	const [postponed, setPostponed] = useState(false);
	const reload = useCallback(() => window.location.reload(), []);
	const later = useCallback(() => setPostponed(true), []);
	if (!phoneOnline) return { kind: "offline" };
	if (updateReady && !postponed) return { kind: "update", reload, later };
	return null;
}
