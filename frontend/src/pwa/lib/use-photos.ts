import { useCallback, useState, useSyncExternalStore, type ClipboardEvent } from "react";
import { describeError } from "./api";
import { prepareImage, type PreparedImage } from "./images";
import { newId } from "./uuid";

export type Shot = PreparedImage & { id: string };

// Foto's bij een antwoord op een kaart staan buiten het scherm: de kaart verdwijnt even terwijl het antwoord op
// "Ongedaan maken" wacht, en komt hij terug (ongedaan gemaakt of mislukt), dan zijn de foto's er nog.
const NONE: Shot[] = [];
const kept = new Map<string, Shot[]>();
const keptListeners = new Set<() => void>();
const subscribeKept = (listener: () => void) => {
	keptListeners.add(listener);
	return () => keptListeners.delete(listener);
};

/** Alleen voor tests: vergeet alle bewaarde foto's. */
export function resetKeptPhotos(): void {
	kept.clear();
	for (const listener of keptListeners) listener();
}

/**
 * De foto's die bij een antwoord, een taak of een bericht horen: kiezen, plakken, weghalen, meerdere.
 * Met `keep` blijven ze bewaard onder die naam, ook als het scherm weggaat, tot `clear`.
 */
export function usePhotos(keep?: string) {
	const [local, setLocal] = useState<Shot[]>([]);
	const stored = useSyncExternalStore(subscribeKept, () => (keep ? (kept.get(keep) ?? NONE) : NONE), () => NONE);
	const photos = keep ? stored : local;
	const setPhotos = useCallback(
		(update: (current: Shot[]) => Shot[]) => {
			if (!keep) return setLocal(update);
			const next = update(kept.get(keep) ?? NONE);
			if (next.length === 0) kept.delete(keep);
			else kept.set(keep, next);
			for (const listener of keptListeners) listener();
		},
		[keep],
	);
	const [error, setError] = useState<string>();

	const add = useCallback(async (files: Iterable<File> | null | undefined) => {
		if (!files) return;
		setError(undefined);
		for (const file of [...files].filter((entry) => entry.type.startsWith("image/"))) {
			try {
				const prepared = await prepareImage(file);
				setPhotos((current) => [...current, { ...prepared, id: newId() }]);
			} catch (failure) {
				setError(describeError(failure));
			}
		}
	}, [setPhotos]);

	const remove = useCallback((id: string) => setPhotos((current) => current.filter((photo) => photo.id !== id)), [setPhotos]);
	const clear = useCallback(() => setPhotos(() => NONE), [setPhotos]);
	return { photos, error, add, remove, clear };
}

/** Een afbeelding uit het klembord (een schermafbeelding) wordt een foto; tekst plakt gewoon. Geeft terug of het een foto was. */
export function pasteImages(event: ClipboardEvent<HTMLElement>, add: (files: File[]) => unknown): boolean {
	const files = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith("image/"));
	if (files.length === 0) return false;
	event.preventDefault();
	void add(files);
	return true;
}
