import { useCallback, useState } from "react";

/**
 * Text typed for something that is not sent yet (a reply on a Stand item, the
 * brief of a new task). It is written the moment it changes, so every way a
 * sheet can close (X, swipe down, tap outside, Escape, the back gesture) keeps
 * it, and it is still there when the phone app is closed and opened again.
 * It is cleared once it is sent.
 *
 * The desktop's chat drafts (renderer/lib/chat-drafts.ts) are scoped to a chat
 * session, with attachments and edits; a reply on the phone is one piece of text
 * per item, so it has its own small store. Photos are not kept.
 */
const PREFIX = "ao.pwa.draft.";
/** A draft nobody came back to is dropped after this long. */
export const DRAFT_KEPT_MS = 14 * 24 * 60 * 60 * 1000;

type Stored = { text: string; savedAt: number };

export function readDraft(key: string, now = Date.now()): string {
	try {
		const raw = window.localStorage.getItem(PREFIX + key);
		if (!raw) return "";
		const stored = JSON.parse(raw) as Partial<Stored>;
		if (typeof stored.text !== "string" || typeof stored.savedAt !== "number" || now - stored.savedAt > DRAFT_KEPT_MS) {
			window.localStorage.removeItem(PREFIX + key);
			return "";
		}
		return stored.text;
	} catch {
		return "";
	}
}

/** Keeps `text` for `key`; nothing but spaces is the same as no draft. */
export function writeDraft(key: string, text: string, now = Date.now()): void {
	try {
		if (!text.trim()) window.localStorage.removeItem(PREFIX + key);
		else window.localStorage.setItem(PREFIX + key, JSON.stringify({ text, savedAt: now } satisfies Stored));
	} catch {
		// Storage is full or off (a private tab): the text still lives in the open sheet.
	}
}

export function clearDraft(key: string): void {
	writeDraft(key, "");
}

export type DraftHandle = {
	/** What the box shows. */
	text: string;
	/** The person typed: shown and kept at once. */
	change: (text: string) => void;
	/** The text is gone for good (sent): shown empty and forgotten. */
	clear: () => void;
	/** The box is emptied while the text is on its way: the kept copy stays until `finish`. */
	park: () => void;
	/** It arrived: the kept copy goes, unless something newer was typed meanwhile. */
	finish: (sent: string) => void;
	/** It did not go: the text is back in the box (before anything typed meanwhile). */
	restore: (sent: string) => void;
};

/**
 * The text of one draft: read when the view opens (or when `key` changes),
 * written on every change, and cleared with `clear` once it is sent. A chat that
 * empties its box on Send and only forgets the text when it arrived uses
 * `park`, then `finish` or `restore`.
 */
export function useDraft(key: string): DraftHandle {
	const [held, setHeld] = useState(() => ({ key, text: readDraft(key) }));
	const text = held.key === key ? held.text : readDraft(key);
	const change = useCallback(
		(next: string) => {
			setHeld({ key, text: next });
			writeDraft(key, next);
		},
		[key],
	);
	const clear = useCallback(() => {
		setHeld({ key, text: "" });
		clearDraft(key);
	}, [key]);
	const park = useCallback(() => setHeld({ key, text: "" }), [key]);
	const finish = useCallback(
		(sent: string) => {
			if (readDraft(key).trim() === sent.trim()) clearDraft(key);
		},
		[key],
	);
	const restore = useCallback(
		(sent: string) => {
			const newer = readDraft(key);
			change(newer.trim() && newer.trim() !== sent.trim() ? `${sent}\n${newer}` : sent);
		},
		[key, change],
	);
	return { text, change, clear, park, finish, restore };
}

/** Stand item reply drafts are named by the item, so two items never share one. */
export const replyDraftKey = (itemKey: string) => `reply.${itemKey}`;
export const NEW_TASK_DRAFT_KEY = "new-task";
/** The message box of one chat. */
export const chatDraftKey = (sessionId: string) => `chat.${sessionId}`;
