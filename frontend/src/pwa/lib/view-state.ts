// Where you were: the tab and the chat that was open. iOS may throw the page away
// while the phone sleeps; this puts you back where you were instead of on Voor jou.
// Only the tab name and the chat's id and title are kept, on this phone, for a few
// hours. No messages, no files, no password: those are asked from the PC again.

import { TABS, type Tab } from "./nav";

const KEY = "ao.pwa.view";
/** After this long away the app starts fresh on Voor jou. */
export const VIEW_KEPT_MS = 6 * 60 * 60 * 1000;

export type SavedView = { tab: Tab; chat?: { sessionId: string; title?: string } };

export function readView(now = Date.now(), storage: Storage | undefined = safeStorage()): SavedView {
	try {
		const raw = storage?.getItem(KEY);
		if (!raw) return { tab: "voorjou" };
		const value = JSON.parse(raw) as { tab?: unknown; chat?: { sessionId?: unknown; title?: unknown }; at?: unknown };
		if (typeof value.at !== "number" || now - value.at > VIEW_KEPT_MS || value.at > now + 60_000) return { tab: "voorjou" };
		const tab = TABS.find((candidate) => candidate === value.tab) ?? "voorjou";
		const chat = value.chat;
		if (chat && typeof chat.sessionId === "string" && chat.sessionId) {
			return { tab, chat: { sessionId: chat.sessionId, title: typeof chat.title === "string" ? chat.title : undefined } };
		}
		return { tab };
	} catch {
		return { tab: "voorjou" };
	}
}

export function writeView(view: SavedView, now = Date.now(), storage: Storage | undefined = safeStorage()): void {
	try {
		storage?.setItem(KEY, JSON.stringify({ ...view, at: now }));
	} catch {
		// A full or blocked store only means the app starts on Voor jou next time.
	}
}

export function clearView(storage: Storage | undefined = safeStorage()): void {
	try {
		storage?.removeItem(KEY);
	} catch {
		// Nothing to clear.
	}
}

function safeStorage(): Storage | undefined {
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}
