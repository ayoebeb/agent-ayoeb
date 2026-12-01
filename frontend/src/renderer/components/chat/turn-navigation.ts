import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useUiStore, type ChatTurnFocus } from "../../stores/ui-store";
import type { ConversationItem } from "../../types/conversation";

/** How long a place the chat moved to stays marked. */
export const LANDING_FLASH_MS = 1800;
/** Older pages fetched, at most, to reach one turn. */
export const TURN_MAX_OLDER_PAGES = 20;
const RETRY_MS = 80;

/** Where a landing sits in the viewport, measured from its top edge. */
export const landingOffset = (node: HTMLElement) => Math.min(96, Math.round(node.clientHeight * 0.2));

/** The brief mark on what the chat just scrolled to. It is a cue, not a state. */
export function useLandingFlash() {
	const timer = useRef<number | undefined>(undefined);
	const marked = useRef<readonly HTMLElement[]>([]);
	const clear = useCallback(() => {
		window.clearTimeout(timer.current);
		for (const element of marked.current) element.removeAttribute("data-anchor-flash");
		marked.current = [];
	}, []);
	const flash = useCallback((elements: readonly HTMLElement[]) => {
		clear();
		for (const element of elements) {
			// Restart the fade when the same place is chosen twice in a row.
			element.removeAttribute("data-anchor-flash");
			void element.offsetWidth;
			element.setAttribute("data-anchor-flash", "");
		}
		marked.current = elements;
		timer.current = window.setTimeout(clear, LANDING_FLASH_MS);
	}, [clear]);
	useEffect(() => clear, [clear]);
	return { flash, clear };
}

type Group = { key: string; turnId?: string; live?: boolean; items: readonly ConversationItem[] };

const startedAt = (group: Group) => Math.min(...group.items.map((item) => Date.parse(item.createdAt)));

/** The turn under way at that time: the last one that had begun by then. */
function closestGroupIndex(groups: readonly Group[], at: number): number {
	for (let index = groups.length - 1; index >= 0; index -= 1) {
		if (startedAt(groups[index]!) <= at) return index;
	}
	return 0;
}

const replies = (group: Group) =>
	group.items.filter((item) => item.kind === "message" && item.role === "assistant" && item.text.trim() !== "");

/**
 * The row of the turn to land in. A steer splits a turn into several rows: take
 * the one under way when the card was written, or the next one with a reply.
 */
function turnRowIndex(groups: readonly Group[], turnId: string, at: number): number {
	const rows = groups.flatMap((group, index) => (group.turnId === turnId ? [index] : []));
	if (rows.length === 0) return -1;
	let from = rows.length - 1;
	while (from > 0 && startedAt(groups[rows[from]!]!) > at) from -= 1;
	return rows.slice(from).find((index) => replies(groups[index]!).length > 0) ?? rows[from]!;
}

/**
 * History pages are cut by sequence, so the oldest turn loaded can be only its
 * tail. A turn is whole when its prompt is loaded, or when output from before it
 * is: only prompts typed ahead of their turn can precede a cut.
 */
function startsAbovePage(groups: readonly Group[], turnId: string): boolean {
	const items = groups.flatMap((group) => group.items);
	const first = items.find((item) => item.turnId === turnId);
	if (!first || (first.kind === "message" && first.role === "user" && !first.continuation)) return false;
	return !items.some((item) =>
		item.turnId !== turnId && item.sequence < first.sequence && !(item.kind === "message" && item.role === "user"));
}

const newSearch = () => ({ pages: 0, items: -1, stalls: 0, waits: 0, draws: 0, settles: 0 });

/**
 * Takes the chat to the answer of one turn: the explanation behind a Stand card.
 * It loads older pages to reach the turn, scrolls to the start of its answer and
 * marks it. A turn that cannot be found leaves the reader at the closest place by
 * time, and says so.
 */
export function useTurnNavigation({ groups, hasOlder, loadingOlder, onLoadOlder, virtualized, scrollToIndex, scroller, content, releaseFollow }: {
	groups: readonly Group[];
	hasOlder?: boolean;
	loadingOlder?: boolean;
	onLoadOlder?: () => void;
	virtualized: boolean;
	/** Brings a row outside the virtual window into it. */
	scrollToIndex: (index: number) => void;
	scroller: RefObject<HTMLElement | null>;
	content: RefObject<HTMLElement | null>;
	releaseFollow: () => void;
}) {
	const { t } = useTranslation();
	const [target, setTarget] = useState<ChatTurnFocus>();
	const search = useRef(newSearch());
	const { flash, clear } = useLandingFlash();
	// Read through a ref: these are new on every render and must not restart a search.
	const actions = useRef({ onLoadOlder, scrollToIndex, releaseFollow });
	actions.current = { onLoadOlder, scrollToIndex, releaseFollow };
	const goToTurn = useCallback((turn: ChatTurnFocus) => {
		search.current = newSearch();
		clear();
		setTarget({ ...turn });
	}, [clear]);

	useEffect(() => {
		// A chat still loading has nothing to search yet.
		if (!target || groups.length === 0) return;
		const state = search.current;
		const look = () => setTarget((current) => (current ? { ...current } : current));
		const again = () => {
			const timer = window.setTimeout(look, RETRY_MS);
			return () => window.clearTimeout(timer);
		};
		const at = Date.parse(target.at);
		let index = target.turnId ? turnRowIndex(groups, target.turnId, at) : -1;
		const found = index >= 0;
		const cut = found && Boolean(hasOlder) && startsAbovePage(groups, target.turnId!);
		if (!found || cut) {
			if (loadingOlder) return;
			const count = groups.reduce((total, group) => total + group.items.length, 0);
			// The turn, or the part of it above the page, is in older history.
			if (hasOlder && actions.current.onLoadOlder && (cut || startedAt(groups[0]!) > at) && state.pages < TURN_MAX_OLDER_PAGES) {
				if (state.items !== count) {
					state.items = count;
					state.pages += 1;
					state.stalls = 0;
					actions.current.onLoadOlder();
					return;
				}
				// The page is not in yet. One that brings nothing ends the search.
				if (state.stalls++ < 10) return again();
			}
		}
		if (!found) {
			// History cached from before the card was written is still refreshing.
			const newest = Math.max(...groups[groups.length - 1]!.items.map((item) => Date.parse(item.createdAt)));
			if (target.turnId && newest < at && state.waits++ < 30) return again();
			index = closestGroupIndex(groups, at);
		}
		const group = groups[index]!;
		const node = scroller.current;
		if (!node) return;
		const row = Array.from(content.current?.querySelectorAll<HTMLElement>("[data-chat-turn]") ?? [])
			.find((element) => element.dataset.chatTurn === group.key);
		// Outside the virtual window, or the chat is still behind another tab.
		if (!row || node.checkVisibility?.() === false) {
			if (state.draws++ >= 30) {
				setTarget(undefined);
				return;
			}
			if (!row && virtualized) actions.current.scrollToIndex(index);
			return again();
		}
		// The answer is what stays outside "Worked for": the closing reply and any
		// written before a bookkeeping call such as `ao stand set`. The find marker
		// is on every reply, also while its turn runs.
		const written = new Map(replies(group).map((item) => [item.id, Date.parse(item.createdAt)]));
		let answer = Array.from(row.querySelectorAll<HTMLElement>("[data-find-message-id]"))
			.filter((element) => written.has(element.dataset.findMessageId ?? "") && !element.closest("[data-turn-worked]"));
		if (group.live) {
			// A running turn shows all it has said: take the reply the card was written
			// after, or else the first one since.
			const before = answer.filter((element) => written.get(element.dataset.findMessageId!)! <= at);
			answer = before.length > 0 ? before.slice(-1) : answer.slice(0, 1);
		}
		const places = answer.length > 0 ? answer : [row];
		const frame = requestAnimationFrame(() => {
			actions.current.releaseFollow();
			const wanted = places[0]!.getBoundingClientRect().top - node.getBoundingClientRect().top - landingOffset(node);
			const before = node.scrollTop;
			if (Math.abs(wanted) > 2 && state.settles++ < 8) {
				node.scrollTop = before + wanted;
				// Rows measured on the way here shift the answer: look again.
				if (node.scrollTop !== before) {
					look();
					return;
				}
			}
			flash(places);
			if (!found) {
				useUiStore.getState().showGlobalToast(t("stand.explanationNotFound"), undefined, {
					placement: "top-center",
					dismissible: true,
					durationMs: 4_000,
					dedupeKey: "chat-turn:missing",
				});
			}
			setTarget(undefined);
		});
		return () => cancelAnimationFrame(frame);
	}, [target, groups, hasOlder, loadingOlder, virtualized, scroller, content, flash, t]);

	return goToTurn;
}
