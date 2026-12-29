import { useEffect, useSyncExternalStore } from "react";
import { hideToast, showToast, TOAST_ACTION_MS } from "./toast";

// Een antwoord gaat niet meteen weg: het wacht 5 seconden, zodat je het ongedaan kunt maken.
// Het mag nooit zoekraken:
//  - gaat de app naar de achtergrond of dicht, dan gaat het antwoord op dat moment weg;
//  - volgt er een tweede antwoord, dan gaat het eerste eerst weg;
//  - elk antwoord gaat precies één keer, ook als er twee dingen tegelijk om "nu versturen" vragen;
//  - mislukt het versturen, dan komt de kaart terug en zegt een melding het ook.

export const UNDO_MS = TOAST_ACTION_MS;
/** Zo lang mag de kaart nodig hebben om terug te komen voor een melding het overneemt. */
const FAILURE_CARD_MS = 250;

type Held = {
	key: string;
	label: string;
	send: () => Promise<unknown>;
	state: "held" | "sending" | "done";
	timer: number | undefined;
	toast: number;
};

export type SendFailure = { label: string; retry: () => void; dismiss: () => void };

let held: Held | undefined;
const failures = new Map<string, SendFailure>();
let failuresSnapshot: ReadonlyMap<string, SendFailure> = new Map();
/** Kaarten die nu in beeld zijn: alleen daar kan een mislukt antwoord bij de kaart zelf staan. */
const watching_ = new Map<string, number>();
const hiding = new Set<string>();
let hidingSnapshot: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function publish() {
	hidingSnapshot = new Set(hiding);
	failuresSnapshot = new Map(failures);
	for (const listener of listeners) listener();
}

function clearFailure(key: string): void {
	if (failures.delete(key)) publish();
}

/** Het mislukte antwoord van deze kaart, om bij de kaart zelf te laten zien. Meldt ook dat de kaart in beeld is. */
export function useSendFailure(key: string): SendFailure | undefined {
	useEffect(() => {
		watching_.set(key, (watching_.get(key) ?? 0) + 1);
		return () => {
			const left = (watching_.get(key) ?? 1) - 1;
			if (left <= 0) watching_.delete(key);
			else watching_.set(key, left);
		};
	}, [key]);
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => failuresSnapshot.get(key),
		() => undefined,
	);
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
		const retry = () => holdSend({ key: entry.key, label: entry.label, send: entry.send, now: true });
		failures.set(entry.key, { label: entry.label, retry, dismiss: () => clearFailure(entry.key) });
		// De kaart komt terug en zegt het zelf. Staat hij niet in beeld (je beantwoordde hem vanuit een chat),
		// dan zegt een melding het, die je kunt sluiten.
		window.setTimeout(() => {
			if (failures.get(entry.key)?.retry === retry && !watching_.has(entry.key)) {
				failures.delete(entry.key);
				publish();
				showToast(`Versturen is niet gelukt: ${entry.label}`, { tone: "error", action: { label: "Opnieuw", run: retry } });
			}
		}, FAILURE_CARD_MS);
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
	failures.delete(key);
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
	failures.clear();
	watching_.clear();
	publish();
}
