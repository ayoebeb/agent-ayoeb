import type { components } from "../../api/schema";
import type { FileAttachmentPayload } from "../hooks/useFileAttachments";
import type { HostId } from "./hosts";

// The Stand's data shapes and the rules that read them. Nothing here touches the
// network, the window or the desktop bridge, so the phone app uses it too.

/**
 * The Stand: what waits on the user and what runs or waits on someone else.
 * Every item is read from the daemon of the computer it belongs to, and an
 * answer goes back to that computer.
 */
export type StandItem = components["schemas"]["StandItemResponse"] & { hostId: HostId };
export type StandAutoItem = components["schemas"]["StandAutoItemResponse"] & { hostId: HostId };
export type StandData = { items: StandItem[]; auto: StandAutoItem[] };
export type StandAnswer = { kind: "option"; option: number } | { kind: "done" } | { kind: "text"; text: string; attachments?: FileAttachmentPayload[] };

const STAND_QUESTION_ID_PREFIX = "waiting.";

/** The id of the card of `ao notify-user --waiting`, one per orchestrator. */
export const standQuestionId = (sessionId: string) => `${STAND_QUESTION_ID_PREFIX}${sessionId}`;
export const isStandQuestion = (item: { id: string }) => item.id.startsWith(STAND_QUESTION_ID_PREFIX);

/**
 * Whether an item still needs the user: unanswered, or answered without knowing
 * that the answer arrived.
 */
export const stillWaits = (item: StandItem) => !item.answeredAt || item.unconfirmed;

export const standItemKey = (item: StandItem) => `${item.hostId}:${item.projectId}:${item.id}`;
export const standAutoKey = (item: StandAutoItem) => `${item.hostId}:${item.kind}:${item.projectId}:${item.key}`;

/** The sections of the Stand's "waiting on you" items, in the order they are shown. */
export const STAND_CATEGORIES = ["decide", "test", "do", "later", "info"] as const;
export type StandCategory = (typeof STAND_CATEGORIES)[number];

/**
 * The section an item belongs in. An item set without a category (an older one,
 * or one from a computer with an older build) is read from what it offers: a
 * question or choices are a decision, a command is something to do.
 */
export function standCategory(item: StandItem): StandCategory {
	const set = STAND_CATEGORIES.find((category) => category === item.category);
	if (set) return set;
	if (isStandQuestion(item) || item.options.length > 0) return "decide";
	if (item.command) return "do";
	return "info";
}

/** One card of the Stand: an item, and the other open items shown inside it. */
export type StandEntry = { item: StandItem; duplicates: StandItem[] };

const normalizedTitle = (title: string) => title.toLocaleLowerCase().replace(/[\p{P}\p{S}\s]+/gu, " ").trim();

/**
 * Unanswered items of one section that say the same thing (same title, or same
 * link) become one card: the newest one, with the others inside it, where each
 * can still be answered. Items of different sections stay apart, and a decision
 * is never grouped: it always has its own card and its own place in the badge.
 * Takes the items as sortStandItems orders them.
 */
export function dedupeStandItems(items: StandItem[]): StandEntry[] {
	const entries: StandEntry[] = [];
	const seen = new Map<string, StandEntry>();
	for (const item of items) {
		const section = item.group === "you" ? standCategory(item) : item.group;
		if (item.answeredAt || section === "decide") {
			entries.push({ item, duplicates: [] });
			continue;
		}
		const title = normalizedTitle(item.title);
		const link = item.link.replace(/\/+$/, "");
		const keys = [
			...(title ? [`${section}\ntitle\n${title}`] : []),
			...(link ? [`${section}\nlink\n${link}`] : []),
		];
		let entry = keys.map((key) => seen.get(key)).find(Boolean);
		if (entry) entry.duplicates.push(item);
		else {
			entry = { item, duplicates: [] };
			entries.push(entry);
		}
		for (const key of keys) if (!seen.has(key)) seen.set(key, entry);
	}
	return entries;
}

const STALE_AFTER_DAYS = 3;
const DUE_NOTICE_DAYS = 3;

/** The local midnight that starts the item's due day, when it has one. */
export function standDueDate(item: StandItem): Date | undefined {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(item.due ?? "");
	return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : undefined;
}

/** An item set aside until a day that is still more than a few days off. */
export function isStandAwaitingDue(item: StandItem, now: number): boolean {
	const due = standDueDate(item);
	if (!due || standCategory(item) !== "later") return false;
	due.setDate(due.getDate() - DUE_NOTICE_DAYS);
	return now < due.getTime();
}

/**
 * An open item nobody has touched for a few days, so the user is asked whether
 * it is still needed. An item set aside until a date is not: its days start
 * counting on that date.
 */
export function isStandItemStale(item: StandItem, now: number): boolean {
	if (item.answeredAt || isStandAwaitingDue(item, now)) return false;
	return now - standQuietSince(item) >= STALE_AFTER_DAYS * 86_400_000;
}

/** When the item was last touched: updated, kept, or (for one set aside) the day it comes back. */
function standQuietSince(item: StandItem): number {
	const due = standCategory(item) === "later" ? standDueDate(item) : undefined;
	return Math.max(Date.parse(item.updatedAt), item.keptAt ? Date.parse(item.keptAt) : 0, due?.getTime() ?? 0);
}

/** Whole days nobody has touched the item. */
export const standQuietDays = (item: StandItem, now: number): number => Math.max(0, Math.floor((now - standQuietSince(item)) / 86_400_000));

/**
 * The card for "Do now": the first open decision, else the first thing to test,
 * else the first thing to do. A fresh item goes before a stale one. `derivedDecision`
 * says a decision AO derived itself (an approval, a worker's question) is waiting;
 * it comes right after the orchestrators' own decisions.
 */
export function pickStandNow(entries: StandEntry[], now: number, derivedDecision: boolean): StandEntry | "derived" | undefined {
	const open = entries.filter(({ item }) => item.group === "you" && !item.answeredAt);
	for (const category of ["decide", "test", "do"] as const) {
		const inCategory = open.filter(({ item }) => standCategory(item) === category);
		const first = inCategory.find(({ item }) => !isStandItemStale(item, now)) ?? inCategory[0];
		if (first) return first;
		if (category === "decide" && derivedDecision) return "derived";
	}
	return undefined;
}

/**
 * How many decisions wait on the user: the one count of Home, the Stand rail and
 * its tab. Only the "decide" section counts: the open items an orchestrator set
 * there (its notify-user question among them) and the derived ones, an approval
 * or question of a worker or orchestrator, a usage-limit prompt, an Autopilot
 * parked item.
 *
 * A rail that lists its project's workers itself passes `liveWorkers`, the
 * number of them that wait, in place of the Stand's slightly older entries.
 */
export function standWaitingCount({ items, auto }: Pick<StandData, "items" | "auto">, liveWorkers?: number): number {
	const open = dedupeStandItems(sortStandItems(items.filter((item) => item.group === "you"))).filter(
		({ item }) => stillWaits(item) && standCategory(item) === "decide",
	).length;
	const derived = auto.filter((item) => item.group === "you" && (liveWorkers === undefined || item.kind !== "worker")).length;
	return open + derived + (liveWorkers ?? 0);
}

/** The newest first: what was just asked is what the user is looking for. */
export function sortStandItems(items: StandItem[]): StandItem[] {
	const settled = (item: StandItem) => (stillWaits(item) ? 0 : 1);
	return [...items].sort((a, b) => settled(a) - settled(b) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}
