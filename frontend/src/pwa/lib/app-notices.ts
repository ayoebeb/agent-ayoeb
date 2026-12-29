// What the app tells you about itself, in three calm cases: this phone has no
// connection, a new version of the app is ready, and (in Safari, before it is on
// the Home Screen) how to put it there. Nothing here reloads the page by itself.

import { useSyncExternalStore } from "react";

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

// --- How to add the app to the Home Screen -----------------------------------------

const HINT_KEY = "ao.pwa.install-hint-closed";

type HintEnv = { userAgent: string; standalone?: boolean };

/** True in Safari on an iPhone or iPad that has not got the app on its Home Screen yet, until the hint is closed. */
export function shouldShowInstallHint(env: HintEnv, storage: Pick<Storage, "getItem"> | undefined = safeStorage()): boolean {
	if (env.standalone !== false) return false; // `undefined` is not iOS, `true` is the installed app
	if (!/iPhone|iPad|iPod/.test(env.userAgent)) return false;
	try {
		return storage?.getItem(HINT_KEY) !== "1";
	} catch {
		return true;
	}
}

export function closeInstallHint(storage: Pick<Storage, "setItem"> | undefined = safeStorage()): void {
	try {
		storage?.setItem(HINT_KEY, "1");
	} catch {
		// Without storage the hint comes back next time, which is harmless.
	}
}

export function currentHintEnv(): HintEnv {
	const nav = navigator as Navigator & { standalone?: boolean };
	return { userAgent: nav.userAgent, standalone: nav.standalone };
}

function safeStorage(): Storage | undefined {
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}
