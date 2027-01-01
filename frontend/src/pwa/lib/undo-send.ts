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
	/** Bij "Opnieuw": eerst kijken of de vraag nog dezelfde is. Zonder dit gaat `send` gewoon opnieuw. */
	resend?: () => Promise<unknown>;
	/** De regel van de melding met "Ongedaan maken". Zonder dit: "Verstuurd: {label}". */
	message?: string;
	/** De hele zin voor de schermlezer, als `message` kort is. */
	spoken?: string;
	/** Gebeurt als je het ongedaan maakt, zodat wie de kaart vasthield hem terug kan zetten. */
	onUndo?: () => void;
	/** Gebeurt als versturen mislukt: de kaart komt terug en zegt het zelf. */
	onFail?: () => void;
	state: "held" | "sending" | "done";
	timer: number | undefined;
	toast: number;
};

export type SendFailure = { label: string; retry: () => void; dismiss: () => void; reason?: string };

/** Het antwoord is bewust niet verstuurd (bijvoorbeeld omdat de vraag intussen veranderd is). De tekst is voor de eigenaar. */
export class NotSent extends Error {}

/** Per kaart: of zijn foutregel nu echt te zien is (op het scherm, niet afgedekt, niet de wegkrimpende kopie). */
const failureLines = new Map<string, () => boolean>();
/** Zo lang mag de kaart nodig hebben om terug te komen en zich te melden, voordat een melding het overneemt. */
export const FAILURE_LINE_MS = 300;

/** Een foutregel op een kaart meldt zich aan, met een vraag "ben je nu te zien?". Geeft de afmelding terug. */
export function registerFailureLine(key: string, visible: () => boolean): () => void {
	failureLines.set(key, visible);
	return () => {
		if (failureLines.get(key) === visible) failureLines.delete(key);
	};
}

let held: Held | undefined;
const failures = new Map<string, SendFailure>();
let failuresSnapshot: ReadonlyMap<string, SendFailure> = new Map();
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

/** Het mislukte antwoord van deze kaart, om ook bij de kaart zelf te laten zien. */
export function useSendFailure(key: string): SendFailure | undefined {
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
	} catch (failure) {
		entry.state = "done";
		// Opnieuw proberen kijkt eerst of de vraag nog dezelfde is. Is hij veranderd, dan is dit antwoord niet meer goed.
		const retry = () => holdSend({ key: entry.key, label: entry.label, send: entry.resend ?? entry.send, resend: entry.resend, now: true });
		const reason = failure instanceof NotSent ? failure.message : undefined;
		entry.onFail?.();
		failures.set(entry.key, { label: entry.label, retry, dismiss: () => clearFailure(entry.key), reason });
		// De kaart komt terug en zegt het zelf. Is zijn foutregel niet te zien (je zit in een chat, op een andere tab, of de kaart
		// staat niet bovenaan), dan zegt een melding het, die je kunt sluiten. Nooit allebei: dezelfde tekst twee keer is ruis.
		window.setTimeout(() => {
			if (failures.get(entry.key)?.retry !== retry) return;
			if (failureLines.get(entry.key)?.()) return;
			showToast(reason ?? `Versturen is niet gelukt: ${entry.label}`, { tone: "error", action: reason ? undefined : { label: "Opnieuw", run: retry } });
		}, FAILURE_LINE_MS);
	} finally {
		hiding.delete(entry.key);
		publish();
	}
}

/**
 * Houdt een antwoord 5 seconden vast en laat een melding met "Ongedaan" zien.
 * `now` stuurt het meteen (voor "Opnieuw" na een mislukte poging).
 */
export function holdSend({
	key,
	label,
	send,
	resend,
	now = false,
	message,
	spoken,
	onUndo,
	onFail,
}: {
	key: string;
	label: string;
	send: () => Promise<unknown>;
	resend?: () => Promise<unknown>;
	now?: boolean;
	message?: string;
	spoken?: string;
	onUndo?: () => void;
	onFail?: () => void;
}): void {
	// Een volgend antwoord duwt het vorige eerst de deur uit.
	if (held) void commit(held);
	failures.delete(key);
	hiding.add(key);
	publish();
	const entry: Held = { key, label, send, resend, message, spoken, onUndo, onFail, state: "held", timer: undefined, toast: 0 };
	if (now) {
		void commit(entry);
		return;
	}
	held = entry;
	entry.toast = showToast(message ?? `Verstuurd: ${label}`, { spoken, action: { label: "Ongedaan maken", run: () => undo(entry) }, ms: UNDO_MS, hold: true });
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
	entry.onUndo?.();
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
	failureLines.clear();
	publish();
}
