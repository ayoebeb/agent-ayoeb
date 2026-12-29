// Where you were: the tab and the chat that was open. iOS may throw the page away
// while the phone sleeps; this puts you back where you were instead of on the Stand.
// Only the tab name and the chat's id and title are kept, on this phone, for a few
// hours. No messages, no files, no password: those are asked from the PC again.

import type { Tab } from "../components/TabBar";

const KEY = "ao.pwa.view";
/** After this long away the app starts fresh on the Stand. */
export const VIEW_KEPT_MS = 6 * 60 * 60 * 1000;

const TABS: readonly Tab[] = ["stand", "chats", "workers"];

export type SavedView = { tab: Tab; chat?: { sessionId: string; title?: string } };

export function readView(now = Date.now(), storage: Storage | undefined = safeStorage()): SavedView {
	try {
		const raw = storage?.getItem(KEY);
		if (!raw) return { tab: "stand" };
		const value = JSON.parse(raw) as { tab?: unknown; chat?: { sessionId?: unknown; title?: unknown }; at?: unknown };
		if (typeof value.at !== "number" || now - value.at > VIEW_KEPT_MS || value.at > now + 60_000) return { tab: "stand" };
		const tab = TABS.find((candidate) => candidate === value.tab) ?? "stand";
		const chat = value.chat;
		if (chat && typeof chat.sessionId === "string" && chat.sessionId) {
			return { tab, chat: { sessionId: chat.sessionId, title: typeof chat.title === "string" ? chat.title : undefined } };
		}
		return { tab };
	} catch {
		return { tab: "stand" };
	}
}

export function writeView(view: SavedView, now = Date.now(), storage: Storage | undefined = safeStorage()): void {
	try {
		storage?.setItem(KEY, JSON.stringify({ ...view, at: now }));
	} catch {
		// A full or blocked store only means the app starts on the Stand next time.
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
