import { useSyncExternalStore } from "react";

/** A card somebody asked to see in its project's Stand, for example a line of the morning card. */
export type StandCardRequest = { hostId: string; projectId: string; id: string };

let pending: StandCardRequest | undefined;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

/** Ask for a card: the project board opens its Stand and selects it once the card is there. */
export function requestStandCard(request: StandCardRequest): void {
	pending = request;
	// Nobody may answer it (the board is not there, the card is gone): it must not jump in later.
	setTimeout(() => clearStandCardRequest(request), 10_000);
	emit();
}

/** The request nobody has answered yet. */
export function usePendingStandCard(): StandCardRequest | undefined {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => pending,
		() => undefined,
	);
}

/** The card was shown, or it is gone: the request is done. */
export function clearStandCardRequest(request: StandCardRequest): void {
	if (pending !== request) return;
	pending = undefined;
	emit();
}
