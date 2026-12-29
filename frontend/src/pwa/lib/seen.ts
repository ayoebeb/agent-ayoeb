import { useSyncExternalStore } from "react";

// Welke chats je al gezien hebt, op deze telefoon. Een chat met een nieuwer antwoord dan je laatste bezoek
// krijgt een blauw puntje. Alleen tijdstippen worden bewaard, geen berichten.

const KEY = "ao.pwa.seen";
type Stored = { baseline: number; seen: Record<string, number> };

let state: Stored | undefined;
const listeners = new Set<() => void>();

function load(): Stored {
	if (state) return state;
	let stored: Partial<Stored> = {};
	try {
		stored = JSON.parse(window.localStorage.getItem(KEY) ?? "{}") as Partial<Stored>;
	} catch {
		stored = {};
	}
	// Wat er al was toen de app voor het eerst startte, telt als gezien: anders is op dag één alles nieuw.
	state = { baseline: typeof stored.baseline === "number" ? stored.baseline : Date.now(), seen: stored.seen && typeof stored.seen === "object" ? stored.seen : {} };
	save();
	return state;
}

function save() {
	try {
		window.localStorage.setItem(KEY, JSON.stringify(state));
	} catch {
		// Zonder opslag blijft het puntje gewoon staan tot je de chat opent.
	}
}

/** Je hebt deze chat nu gezien. */
export function markSeen(sessionId: string, at = Date.now()): void {
	const current = load();
	if ((current.seen[sessionId] ?? 0) >= at) return;
	state = { ...current, seen: { ...current.seen, [sessionId]: at } };
	save();
	for (const listener of listeners) listener();
}

/** Of het antwoord van `at` nieuw is voor deze chat. */
export function isNewSince(seen: Stored, sessionId: string, at: number): boolean {
	return at > Math.max(seen.baseline, seen.seen[sessionId] ?? 0);
}

export function useSeen(): Stored {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		load,
		load,
	);
}

/** Alleen voor tests. */
export function resetSeen(): void {
	state = undefined;
	for (const listener of listeners) listener();
}
