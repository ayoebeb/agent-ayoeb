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
		let index = target.turnId ? groups.findIndex((group) => group.turnId === target.turnId) : -1;
		const found = index >= 0;
		if (!found) {
			if (loadingOlder) return;
			const at = Date.parse(target.at);
			const count = groups.reduce((total, group) => total + group.items.length, 0);
			if (hasOlder && actions.current.onLoadOlder && startedAt(groups[0]!) > at && state.pages < TURN_MAX_OLDER_PAGES) {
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
		// written before a bookkeeping call such as `ao stand set`. A turn without
		// one yet (still running) is marked whole.
		const replies = new Set(group.items.flatMap((item) =>
			item.kind === "message" && item.role === "assistant" && item.text.trim() ? [item.id] : []));
		const answer = Array.from(row.querySelectorAll<HTMLElement>("[data-chat-message-id]"))
			.filter((element) => replies.has(element.dataset.chatMessageId ?? "") && !element.closest("[data-turn-worked]"));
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
