import { useCallback, useEffect, useRef, useState } from "react";
import type { Picked } from "./upload";

// De foto's en bestanden die je hebt gekozen maar nog niet verstuurd, bewaard naast de tekst van het concept
// (zie drafts.ts), zodat ze een herstart van de app overleven. Ze staan in IndexedDB: foto's zijn te groot voor
// localStorage. Kan dat niet (een privé-tabblad, geen ruimte), dan blijven ze zoals vroeger in het geheugen.

type Stored = Picked extends infer P ? (P extends Picked ? Omit<P, "previewUrl"> : never) : never;

export type PhotoDraftStore = {
	load: (key: string) => Promise<Stored[]>;
	save: (key: string, items: Stored[]) => Promise<void>;
};

const DB = "ao-pwa";
const STORE = "photo-drafts";
/** Een concept waar niemand op terugkwam is na zo lang weg, net als de tekst (zie drafts.ts). */
const KEPT_MS = 14 * 24 * 60 * 60 * 1000;

function open(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB, 1);
		request.onupgradeneeded = () => request.result.createObjectStore(STORE);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

function idbStore(): PhotoDraftStore | undefined {
	if (typeof indexedDB === "undefined") return undefined;
	return {
		async load(key) {
			const db = await open();
			return new Promise((resolve, reject) => {
				const request = db.transaction(STORE).objectStore(STORE).get(key);
				request.onsuccess = () => {
					const value = request.result as { items?: Stored[]; savedAt?: number } | undefined;
					resolve(value?.items && typeof value.savedAt === "number" && Date.now() - value.savedAt <= KEPT_MS ? value.items : []);
				};
				request.onerror = () => reject(request.error);
			});
		},
		async save(key, items) {
			const db = await open();
			return new Promise((resolve, reject) => {
				const tx = db.transaction(STORE, "readwrite");
				if (items.length === 0) tx.objectStore(STORE).delete(key);
				else tx.objectStore(STORE).put({ items, savedAt: Date.now() }, key);
				tx.oncomplete = () => resolve();
				tx.onerror = () => reject(tx.error);
			});
		},
	};
}

let store: PhotoDraftStore | undefined = idbStore();

/** Alleen voor tests: een eigen opslag (of geen). */
export function setPhotoDraftStore(next: PhotoDraftStore | undefined): void {
	store = next;
}

/** Een foto weer laten zien: het voorbeeld is een gewone data-url, want een blob-url van vóór de herstart bestaat niet meer. */
const withPreview = (item: Stored): Picked => (item.kind === "image" ? { ...item, previewUrl: `data:${item.image.mimeType};base64,${item.image.data}` } : item);
const withoutPreview = ({ previewUrl: _preview, ...rest }: Picked): Stored => rest;

/**
 * De gekozen foto's van één concept. Ze worden bewaard zodra je ze kiest. Verstuur je ze, dan blijft de bewaarde kopie
 * staan tot het is aangekomen (`park`, dan `finish`), net als de tekst; mislukt het, dan staan ze weer in het vak.
 */
export function usePickedFiles(key: string) {
	const [picked, setState] = useState<Picked[]>([]);
	const ready = useRef(false);
	const parked = useRef(false);
	const latest = useRef<Picked[]>([]);
	latest.current = picked;

	useEffect(() => {
		let live = true;
		ready.current = false;
		const done = () => {
			if (live) ready.current = true;
		};
		if (!store) {
			done();
			return () => {
				live = false;
			};
		}
		store
			.load(key)
			.then((items) => {
				if (live && items.length > 0) setState((current) => (current.length > 0 ? current : items.map(withPreview)));
			})
			.catch(() => undefined)
			.finally(done);
		return () => {
			live = false;
		};
	}, [key]);

	useEffect(() => {
		if (!ready.current || parked.current || !store) return;
		void store.save(key, picked.map(withoutPreview)).catch(() => undefined);
	}, [picked, key]);

	const set = useCallback((update: Picked[] | ((current: Picked[]) => Picked[])) => {
		parked.current = false;
		setState(update);
	}, []);
	/** Het vak loopt leeg terwijl het onderweg is; de bewaarde kopie blijft. */
	const park = useCallback(() => {
		parked.current = true;
		setState([]);
	}, []);
	/** Het is aangekomen: de bewaarde kopie gaat weg, behalve wat je intussen nieuw koos. */
	const finish = useCallback(() => {
		parked.current = false;
		if (ready.current && store) void store.save(key, latest.current.map(withoutPreview)).catch(() => undefined);
	}, [key]);
	/** Het ging niet: ze staan weer in het vak, voor wat je intussen koos. */
	const restore = useCallback((items: Picked[]) => set((current) => [...items, ...current]), [set]);
	return { picked, set, park, finish, restore };
}
