import {
	dedupeStandItems,
	isStandQuestion,
	pickStandNow,
	sortStandItems,
	standCategory,
	standItemKey,
	stillWaits,
	type StandAutoItem,
	type StandEntry,
	type StandItem,
} from "./stand-model";

/** The columns of the Stand board, left to right. Info items are not a column: they are one bar above it. */
export const STAND_COLUMNS = ["decide", "test", "do", "others", "later"] as const;
export type StandColumn = (typeof STAND_COLUMNS)[number];

/** The dot of each column's header. */
export const STAND_COLUMN_DOT: Record<StandColumn, string> = {
	decide: "bg-status-working",
	test: "bg-status-validating",
	do: "bg-status-in-review",
	others: "bg-status-merged",
	later: "bg-muted-foreground",
};

/**
 * The column an item is on. What runs or waits on someone else is its own
 * column; what waits on the user is read from its category. "info" is no column.
 */
export function standColumn(item: StandItem): StandColumn | "info" {
	if (item.group === "others") return "others";
	const category = standCategory(item);
	return category === "info" ? "info" : category;
}

/** A project as the filter chips name it. */
export type StandProject = { key: string; name: string };

export const standProjectKey = (item: { hostId: string; projectId: string }) => `${item.hostId}:${item.projectId}`;

/** Every project the Stand has something of, by name. */
export function standProjects(items: readonly StandItem[], auto: readonly StandAutoItem[]): StandProject[] {
	const byKey = new Map<string, StandProject>();
	for (const item of [...items, ...auto]) {
		const key = standProjectKey(item);
		if (!byKey.has(key)) byKey.set(key, { key, name: item.projectName || item.projectId });
	}
	return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const PROJECT_DOTS = ["bg-status-working", "bg-status-validating", "bg-status-in-review", "bg-status-merged", "bg-status-ready"] as const;

/** A project's colour: the same one every time, from its key. */
export function standProjectDot(key: string): string {
	let hash = 0;
	for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return PROJECT_DOTS[hash % PROJECT_DOTS.length]!;
}

/** What a card's one pill says: the orchestrator's recommended choice, else its first, else the one thing the item offers. */
export type StandPrimary = { kind: "option"; label: string } | { kind: "reply" | "copy" | "link" | "dismiss" | "done" | "none" };

export function standPrimary(item: StandItem): StandPrimary {
	if (item.group === "others") return item.link ? { kind: "link" } : { kind: "none" };
	if (item.options.length > 0) {
		const recommended = item.options.find((option) => option.recommended) ?? item.options[0]!;
		return { kind: "option", label: recommended.label };
	}
	if (isStandQuestion(item)) return { kind: "reply" };
	if (item.command) return { kind: "copy" };
	if (item.link) return { kind: "link" };
	return standCategory(item) === "info" ? { kind: "dismiss" } : { kind: "done" };
}

export type StandBoardModel = {
	/** Cards of each column: items that say the same thing are one card. */
	columns: Record<StandColumn, StandEntry[]>;
	/** Derived waits (an approval, a worker's question) of the "decide" and "others" columns. */
	derived: Record<"decide" | "others", StandAutoItem[]>;
	/** For-info items: one bar above the board, not cards. */
	info: StandItem[];
	/** The one card marked "Do now". */
	nowKey: string | undefined;
	/** Nothing at all is on the board. */
	empty: boolean;
};

/**
 * Lays the Stand out in columns. `held` names the column a card was in when the
 * user started a reply or a confirmation on it: that card stays there, whatever
 * a refresh brings, so what they are doing does not move.
 */
export function buildStandBoard({ items, auto, now, projectKey, held = new Map() }: {
	/** As useStand orders them: open first, newest first. */
	items: readonly StandItem[];
	auto: readonly StandAutoItem[];
	now: number;
	/** Only this project (as standProjectKey), or every one. */
	projectKey?: string;
	held?: ReadonlyMap<string, StandColumn>;
}): StandBoardModel {
	const inProject = <T extends { hostId: string; projectId: string }>(each: T) => !projectKey || standProjectKey(each) === projectKey;
	const entries = dedupeStandItems(sortStandItems(items.filter(inProject)));
	const columns: Record<StandColumn, StandEntry[]> = { decide: [], test: [], do: [], others: [], later: [] };
	const info: StandItem[] = [];
	const heldColumn = (entry: StandEntry) => [entry.item, ...entry.duplicates].map((each) => held.get(standItemKey(each))).find(Boolean);
	for (const entry of entries) {
		const column = heldColumn(entry) ?? standColumn(entry.item);
		// A for-info item is a bar above the board, not a card.
		if (column === "info") info.push(entry.item);
		else columns[column].push(entry);
	}
	const derived = {
		decide: auto.filter(inProject).filter((item) => item.group === "you"),
		others: auto.filter(inProject).filter((item) => item.group === "others"),
	};
	const open = entries.filter((entry) => !held.has(standItemKey(entry.item)));
	const picked = pickStandNow(open, now, derived.decide.length > 0);
	const nowKey = picked && picked !== "derived" ? standItemKey(picked.item) : undefined;
	const empty = Object.values(columns).every((cards) => cards.length === 0) && derived.decide.length + derived.others.length === 0 && info.length === 0;
	return { columns, derived, info, nowKey, empty };
}

/** How many cards still wait on the user in a column (an answered card does not). */
export const standColumnCount = (model: StandBoardModel, column: StandColumn): number =>
	model.columns[column].filter(({ item }) => stillWaits(item) || column === "others").length +
	(column === "decide" ? model.derived.decide.length : column === "others" ? model.derived.others.length : 0);

const DONE_LOG_KEY = "ao.stand.done-log";
const WEEK_MS = 7 * 86_400_000;

type DoneLog = Record<string, number>;

function readDoneLog(now: number): DoneLog {
	try {
		const stored: unknown = JSON.parse(window.localStorage.getItem(DONE_LOG_KEY) ?? "{}");
		if (!stored || typeof stored !== "object") return {};
		return Object.fromEntries(Object.entries(stored as DoneLog).filter(([, at]) => typeof at === "number" && now - at < WEEK_MS));
	} catch {
		return {};
	}
}

/** Remembers that the user finished an item, for the board's "done this week" count. */
export function recordStandDone(item: StandItem, now = Date.now()): void {
	const log = readDoneLog(now);
	log[`${standItemKey(item)}:${item.revision}`] = now;
	try {
		window.localStorage.setItem(DONE_LOG_KEY, JSON.stringify(log));
	} catch {
		// Without storage only the items still on the board are counted.
	}
}

/** How many items were finished in the last week: the ones this app saw finished, and the answered ones still on the board. */
export function standDoneThisWeek(items: readonly StandItem[], now: number): number {
	const keys = new Set(Object.keys(readDoneLog(now)));
	for (const item of items) if (item.answeredAt && now - Date.parse(item.answeredAt) < WEEK_MS) keys.add(`${standItemKey(item)}:${item.revision}`);
	return keys.size;
}
