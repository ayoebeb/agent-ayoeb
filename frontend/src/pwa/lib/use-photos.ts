import { useCallback, useState, type ClipboardEvent } from "react";
import { describeError } from "./api";
import { prepareImage, type PreparedImage } from "./images";
import { newId } from "./uuid";

export type Shot = PreparedImage & { id: string };

/** De foto's die bij een antwoord, een taak of een bericht horen: kiezen, plakken, weghalen, meerdere. */
export function usePhotos() {
	const [photos, setPhotos] = useState<Shot[]>([]);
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
	}, []);

	const remove = useCallback((id: string) => setPhotos((current) => current.filter((photo) => photo.id !== id)), []);
	const clear = useCallback(() => setPhotos([]), []);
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
