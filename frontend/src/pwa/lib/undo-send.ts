import { useSyncExternalStore } from "react";
import { hideToast, showToast, TOAST_ACTION_MS } from "./toast";

// Een antwoord gaat niet meteen weg: het wacht 5 seconden, zodat je het ongedaan kunt maken.
// Het mag nooit zoekraken:
//  - gaat de app naar de achtergrond of dicht, dan gaat het antwoord op dat moment weg;
//  - volgt er een tweede antwoord, dan gaat het eerste eerst weg;
//  - elk antwoord gaat precies één keer, ook als er twee dingen tegelijk om "nu versturen" vragen;
//  - mislukt het versturen, dan komt de kaart terug en zegt een melding het ook.

export const UNDO_MS = TOAST_ACTION_MS;

type Held = {
	key: string;
	label: string;
	send: () => Promise<unknown>;
	state: "held" | "sending" | "done";
	timer: number | undefined;
	toast: number;
};

let held: Held | undefined;
const hiding = new Set<string>();
let hidingSnapshot: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function publish() {
	hidingSnapshot = new Set(hiding);
	for (const listener of listeners) listener();
}

/** De kaarten die nu even weg zijn omdat hun antwoord nog kan worden teruggehaald of onderweg is. */
export function useHiddenKeys(): ReadonlySet<string> {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => hidingSnapshot,
		() => hidingSnapshot,
	);
}

async function commit(entry: Held): Promise<void> {
	if (entry.state !== "held") return;
	entry.state = "sending";
	window.clearTimeout(entry.timer);
	if (held === entry) held = undefined;
	hideToast(entry.toast);
	try {
		await entry.send();
		entry.state = "done";
	} catch {
		entry.state = "done";
		showToast(`Versturen is niet gelukt: ${entry.label}`, {
			tone: "error",
			action: { label: "Opnieuw", run: () => holdSend({ key: entry.key, label: entry.label, send: entry.send, now: true }) },
		});
	} finally {
		hiding.delete(entry.key);
		publish();
	}
}

/**
 * Houdt een antwoord 5 seconden vast en laat een melding met "Ongedaan" zien.
 * `now` stuurt het meteen (voor "Opnieuw" na een mislukte poging).
 */
export function holdSend({ key, label, send, now = false }: { key: string; label: string; send: () => Promise<unknown>; now?: boolean }): void {
	// Een volgend antwoord duwt het vorige eerst de deur uit.
	if (held) void commit(held);
	hiding.add(key);
	publish();
	const entry: Held = { key, label, send, state: "held", timer: undefined, toast: 0 };
	if (now) {
		void commit(entry);
		return;
	}
	held = entry;
	entry.toast = showToast(`Verstuurd: ${label}`, { action: { label: "Ongedaan maken", run: () => undo(entry) }, ms: UNDO_MS });
	entry.timer = window.setTimeout(() => void commit(entry), UNDO_MS);
}

function undo(entry: Held): void {
	if (entry.state !== "held") return;
	entry.state = "done";
	window.clearTimeout(entry.timer);
	if (held === entry) held = undefined;
	hiding.delete(entry.key);
	hideToast(entry.toast);
	publish();
}

/** Verstuurt wat nog wacht, meteen. */
export function flushHeld(): void {
	if (held) void commit(held);
}

/** Of er nu een antwoord wacht. */
export const hasHeld = (): boolean => held !== undefined;

let watching = false;
/** Stuurt het wachtende antwoord weg zodra de app naar de achtergrond gaat of sluit. Eén keer aanroepen. */
export function watchBackground(): () => void {
	if (watching) return () => undefined;
	watching = true;
	const onHidden = () => {
		if (document.visibilityState === "hidden") flushHeld();
	};
	document.addEventListener("visibilitychange", onHidden);
	window.addEventListener("pagehide", flushHeld);
	return () => {
		watching = false;
		document.removeEventListener("visibilitychange", onHidden);
		window.removeEventListener("pagehide", flushHeld);
		flushHeld();
	};
}

/** Alleen voor tests: vergeet alles. */
export function resetUndoSend(): void {
	if (held) window.clearTimeout(held.timer);
	held = undefined;
	hiding.clear();
	publish();
}
