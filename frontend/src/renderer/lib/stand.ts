import type { QueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiErrorException } from "./api-error-exception";
import { apiClient } from "./api-client";
import { userClientHeaders } from "./command-runs";
import { clientForHost } from "./host-clients";
import { LOCAL_HOST, type HostId } from "./hosts";
import type { FileAttachmentPayload } from "../hooks/useFileAttachments";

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

export const allStandQueryKey = ["stand"] as const;
export const standQueryKey = (hostId: HostId, projectId?: string) => ["stand", hostId, projectId ?? ""] as const;

const clientFor = (hostId: HostId): typeof apiClient => (hostId === LOCAL_HOST ? apiClient : clientForHost(hostId));

/**
 * One computer's Stand, of one project or all. A computer running a build from
 * before the Stand existed has no such route: that reads as nothing there.
 */
export async function fetchStand(hostId: HostId, projectId?: string): Promise<StandData> {
	const { data, error, response } = await clientFor(hostId).GET("/api/v1/stand", {
		params: { query: projectId ? { projectId } : {} },
	});
	if (response?.status === 404 || response?.status === 501) return { items: [], auto: [] };
	if (error || !data) throw apiErrorException(error, "Could not load the Stand");
	const keeps = readLocalKeeps();
	return {
		items: data.items.map((item) => withLocalKeep({ ...item, hostId }, keeps)),
		auto: data.auto.map((item) => ({ ...item, hostId })),
	};
}

/**
 * Sends the user's answer to the orchestrator that owns the item. It names the
 * version the user saw, so an item that changed meanwhile is refused instead of
 * answered blind. Nothing the item describes is performed here.
 *
 * The daemon takes an answer only from the app window, which proves itself with
 * its key, or from a paired device; anything else it refuses in its own words.
 */
export async function answerStandItem(item: StandItem, answer: StandAnswer): Promise<void> {
	const userHeaders = await userClientHeaders(item.hostId).catch(() => ({}));
	// Files make a slow upload: the daemon gives such a request its longer time limit.
	const headers = answer.kind === "text" && answer.attachments?.length ? { ...userHeaders, "X-AO-Attachment-Upload": "1" } : userHeaders;
	const { error } = await clientFor(item.hostId).POST("/api/v1/stand/projects/{projectId}/items/{itemId}/answer", {
		params: { path: { projectId: item.projectId, itemId: item.id } },
		headers,
		body: { ...answer, revision: item.revision },
	});
	if (error) throw apiErrorException(error);
}

/**
 * Removes the version of an item the user saw. Nothing is sent to the
 * orchestrator.
 */
export async function dismissStandItem(item: StandItem): Promise<void> {
	const headers = await userClientHeaders(item.hostId).catch(() => ({}));
	const { error } = await clientFor(item.hostId).POST("/api/v1/stand/projects/{projectId}/items/{itemId}/dismiss", {
		params: { path: { projectId: item.projectId, itemId: item.id } },
		headers,
		body: { revision: item.revision },
	});
	if (error) throw apiErrorException(error);
}

/**
 * Tells the daemon the version of an item the user saw is still needed, so it
 * counts as fresh again. A linked computer on a build from before that route
 * existed cannot take it: the keep is then remembered in this app.
 */
export async function keepStandItem(item: StandItem): Promise<void> {
	const headers = await userClientHeaders(item.hostId).catch(() => ({}));
	const { error, response } = await clientFor(item.hostId).POST("/api/v1/stand/projects/{projectId}/items/{itemId}/keep", {
		params: { path: { projectId: item.projectId, itemId: item.id } },
		headers,
		body: { revision: item.revision },
	});
	if (!error) return;
	// A missing item is a 404 too, but with a code of its own.
	const code = (error as { code?: string }).code;
	if (code === "ROUTE_NOT_FOUND" || (response?.status === 404 && !code)) return rememberLocalKeep(item);
	throw apiErrorException(error);
}

const LOCAL_KEEPS_KEY = "ao.stand.keptLocally";
const LOCAL_KEEPS_MAX_AGE_MS = 30 * 86_400_000;

/** When this app kept an item its computer could not, per version of the item. */
type LocalKeeps = Record<string, string>;

const localKeepKey = (item: StandItem) => `${standItemKey(item)}:${item.revision}`;

function readLocalKeeps(): LocalKeeps {
	try {
		const stored: unknown = JSON.parse(window.localStorage.getItem(LOCAL_KEEPS_KEY) ?? "{}");
		return stored && typeof stored === "object" ? (stored as LocalKeeps) : {};
	} catch {
		return {};
	}
}

function rememberLocalKeep(item: StandItem): void {
	const now = Date.now();
	const keeps = Object.fromEntries(Object.entries(readLocalKeeps()).filter(([, at]) => now - Date.parse(at) < LOCAL_KEEPS_MAX_AGE_MS));
	keeps[localKeepKey(item)] = new Date(now).toISOString();
	try {
		window.localStorage.setItem(LOCAL_KEEPS_KEY, JSON.stringify(keeps));
	} catch {
		// Without storage the line comes back; nothing else is lost.
	}
}

function withLocalKeep(item: StandItem, keeps: LocalKeeps): StandItem {
	const at = keeps[localKeepKey(item)];
	if (!at || (item.keptAt && Date.parse(item.keptAt) >= Date.parse(at))) return item;
	return { ...item, keptAt: at };
}

export function refreshStand(queryClient: QueryClient): Promise<void> {
	return queryClient.invalidateQueries({ queryKey: allStandQueryKey });
}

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
