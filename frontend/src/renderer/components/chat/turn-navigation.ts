import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useUiStore, type ChatTurnFocus } from "../../stores/ui-store";
import { isSteer, type ConversationItem, type ConversationTurn } from "../../types/conversation";
import { keptReplyIndexes } from "./turn-reply";

/** How long a place the chat moved to stays marked. */
export const LANDING_FLASH_MS = 1800;
/** Older pages fetched, at most, to reach one turn. */
export const TURN_MAX_OLDER_PAGES = 20;
const RETRY_MS = 80;
/** How long a cached history may take to catch up with the card, at most. */
const REFRESH_WAIT_MS = 15_000;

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
 * tail. A turn is known to be whole when its prompt is loaded, or output made
 * before it was asked for is. Anything newer, such as an activity of no turn
 * among its items, says nothing about where it starts.
 */
function startsAbovePage(groups: readonly Group[], turnId: string, requestedAt: number): boolean {
	const items = groups.flatMap((group) => group.items);
	const first = items.find((item) => item.turnId === turnId);
	if (!first || (first.kind === "message" && first.role === "user" && !first.continuation)) return false;
	// A prompt typed ahead of its turn is older than the output around it.
	return !items.some((item) =>
		item.turnId !== turnId && Date.parse(item.createdAt) < requestedAt && !(item.kind === "message" && item.role === "user"));
}

/** One turn's items as the rows the chat draws them in: a steer starts a new one. */
function turnRows(items: readonly ConversationItem[], turn: ConversationTurn): Group[] {
	const rows: ConversationItem[][] = [];
	for (const item of items) {
		if (item.turnId !== turn.id) continue;
		const startsRow = item.kind === "activity" && isSteer(item) && !item.detail?.senderSessionId;
		if (rows.length === 0 || startsRow) rows.push([]);
		rows.at(-1)!.push(item);
	}
	return rows.map((row, index) => ({
		key: `${turn.id}:${index}`,
		turnId: turn.id,
		live: turn.state === "running" && index === rows.length - 1,
		items: row,
	}));
}

/** The answer of one row: its closing reply with what stays outside "Worked for". */
function answerOf(row: Group, at: number): ConversationItem[] {
	const written = replies(row);
	if (row.live) {
		// A running turn has no closing reply yet: take the one the card was
		// written after, or else the first one since.
		const before = written.filter((item) => Date.parse(item.createdAt) <= at);
		return before.length > 0 ? before.slice(-1) : written.slice(0, 1);
	}
	const final = written.at(-1);
	if (!final) return [];
	const runs = row.items.map((item) => ({ kind: item.kind === "activity" ? "activities" as const : "single" as const, items: [item] }));
	const finalIndex = row.items.indexOf(final);
	const kept = keptReplyIndexes(runs, finalIndex, 0);
	return row.items.filter((_item, index) => index === finalIndex || kept.has(index));
}

/**
 * What the agent answered in one turn, as markdown: the explanation behind a Stand
 * card, from the same row the chat lands on. `whole` is false while the turn, or
 * its start, can still be in an older page of history.
 */
export function turnExplanation(
	history: { items: readonly ConversationItem[]; turns: readonly ConversationTurn[] },
	turnId: string,
	at: number,
): { text: string; whole: boolean } {
	const turn = history.turns.find((candidate) => candidate.id === turnId);
	const rows = turn ? turnRows(history.items, turn) : [];
	if (!turn || rows.length === 0) return { text: "", whole: false };
	const text = answerOf(rows[turnRowIndex(rows, turnId, at)]!, at)
		.map((item) => (item.kind === "message" ? item.text.trim() : ""))
		.join("\n\n");
	return { text, whole: !startsAbovePage([{ key: "history", items: history.items }], turnId, Date.parse(turn.requestedAt)) };
}

const newSearch = () => ({ since: Date.now(), pages: 0, items: -1, stalls: 0, waits: 0, draws: 0, settles: 0 });

/**
 * Takes the chat to the answer of one turn: the explanation behind a Stand card.
 * It loads older pages to reach the turn, scrolls to the start of its answer and
 * marks it. A turn that cannot be found leaves the reader at the closest place by
 * time, and says so.
 */
export function useTurnNavigation({ groups, turns, refreshing, hasOlder, loadingOlder, onLoadOlder, virtualized, scrollToIndex, scroller, content, releaseFollow }: {
	groups: readonly Group[];
	turns: readonly ConversationTurn[];
	/** The history is a cached copy still being brought up to date. */
	refreshing?: boolean;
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
		const turn = turns.find((entry) => entry.id === target.turnId);
		const cut = found && Boolean(hasOlder) && startsAbovePage(groups, target.turnId!, Date.parse(turn?.requestedAt ?? ""));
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
		// A cached history can predate the card, even one that already shows the
		// turn: hold the request until it has caught up or its refresh is done.
		const caughtUp = Date.parse(turn?.completedAt ?? "") >= at
			|| groups.some((group) => group.items.some((item) => Date.parse(item.createdAt) >= at));
		if (target.turnId && !caughtUp && Date.now() - state.since < REFRESH_WAIT_MS && (refreshing || state.waits++ < 30)) return again();
		if (!found) index = closestGroupIndex(groups, at);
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
	}, [target, groups, turns, refreshing, hasOlder, loadingOlder, virtualized, scroller, content, flash, t]);

	return goToTurn;
}
