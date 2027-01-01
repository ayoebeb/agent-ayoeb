import { useSyncExternalStore } from "react";

// De ene melding bovenaan het scherm ("Verstuurd: … Ongedaan"). Eén tegelijk: een nieuwe vervangt de oude,
// behalve een melding die je nog iets laat doen (`hold`, de "Ongedaan maken" van een antwoord dat nog wacht):
// die blijft staan tot hij klaar is, en andere meldingen wachten dan in de rij.

export type ToastAction = { label: string; run: () => void };
/** `spoken`: de hele zin voor de schermlezer, als `text` kort is gehouden om de kaart niet te bedekken. */
export type Toast = { id: number; text: string; spoken?: string; action?: ToastAction; tone?: "error"; hold?: boolean };
type ToastOptions = { action?: ToastAction; tone?: "error"; ms?: number; hold?: boolean; spoken?: string };

let current: Toast | undefined;
let timer: number | undefined;
let counter = 0;
const queue: { toast: Toast; ms: number }[] = [];
const listeners = new Set<() => void>();

const emit = () => {
	for (const listener of listeners) listener();
};

export const TOAST_MS = 2600;
export const TOAST_ACTION_MS = 5000;
/** Een fout blijft langer staan: die moet je kunnen lezen. */
export const TOAST_ERROR_MS = 8000;

function display(toast: Toast, ms: number): void {
	window.clearTimeout(timer);
	current = toast;
	timer = window.setTimeout(() => hideToast(toast.id), ms);
	emit();
}

/** Laat een melding zien. Geeft het nummer terug, waarmee `hideToast` precies deze weghaalt. */
export function showToast(text: string, options: ToastOptions = {}): number {
	const id = ++counter;
	const toast: Toast = { id, text, spoken: options.spoken, action: options.action, tone: options.tone, hold: options.hold };
	const ms = options.ms ?? (options.tone === "error" ? TOAST_ERROR_MS : options.action ? TOAST_ACTION_MS : TOAST_MS);
	// Een melding die je nog iets laat doen wordt niet weggeduwd: de nieuwe wacht tot die klaar is.
	if (current?.hold && !options.hold) {
		queue.push({ toast, ms });
		return id;
	}
	display(toast, ms);
	return id;
}

export function hideToast(id?: number): void {
	if (id !== undefined && current?.id !== id) {
		const queued = queue.findIndex((entry) => entry.toast.id === id);
		if (queued >= 0) queue.splice(queued, 1);
		return;
	}
	if (!current) return;
	window.clearTimeout(timer);
	current = undefined;
	const next = queue.shift();
	if (next) display(next.toast, next.ms);
	else emit();
}

export function useToast(): Toast | undefined {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => current,
		() => undefined,
	);
}

/** De melding die nu staat (voor tests en voor code buiten React). */
export const toastNow = (): Toast | undefined => current;

/** Alleen voor tests: vergeet alle meldingen. */
export function resetToasts(): void {
	window.clearTimeout(timer);
	current = undefined;
	queue.length = 0;
	emit();
}
