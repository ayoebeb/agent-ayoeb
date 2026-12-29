import { useSyncExternalStore } from "react";

// De ene melding onderaan het scherm ("Verstuurd: … Ongedaan"). Eén tegelijk: een nieuwe vervangt de oude.

export type ToastAction = { label: string; run: () => void };
export type Toast = { id: number; text: string; action?: ToastAction; tone?: "error" };

let current: Toast | undefined;
let timer: number | undefined;
let counter = 0;
const listeners = new Set<() => void>();

const emit = () => {
	for (const listener of listeners) listener();
};

export const TOAST_MS = 2600;
export const TOAST_ACTION_MS = 5000;
/** Een fout blijft langer staan: die moet je kunnen lezen. */
export const TOAST_ERROR_MS = 8000;

/** Laat een melding zien. Geeft het nummer terug, waarmee `hideToast` precies deze weghaalt. */
export function showToast(text: string, options: { action?: ToastAction; tone?: "error"; ms?: number } = {}): number {
	window.clearTimeout(timer);
	const id = ++counter;
	current = { id, text, action: options.action, tone: options.tone };
	const ms = options.ms ?? (options.tone === "error" ? TOAST_ERROR_MS : options.action ? TOAST_ACTION_MS : TOAST_MS);
	timer = window.setTimeout(() => hideToast(id), ms);
	emit();
	return id;
}

export function hideToast(id?: number): void {
	if (!current || (id !== undefined && current.id !== id)) return;
	window.clearTimeout(timer);
	current = undefined;
	emit();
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
