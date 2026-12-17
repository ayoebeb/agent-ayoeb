import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostId } from "./hosts";
import {
	dedupeStandItems,
	fetchStand,
	isStandAwaitingDue,
	isStandItemStale,
	keepStandItem,
	pickStandNow,
	sortStandItems,
	standCategory,
	standWaitingCount,
	type StandAutoItem,
	type StandItem,
} from "./stand";

const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock("./host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("./host-clients")>()),
	clientForHost: () => client,
}));
vi.mock("./command-runs", async (importOriginal) => ({
	...(await importOriginal<typeof import("./command-runs")>()),
	userClientHeaders: async () => ({}),
}));

const DAY = 86_400_000;
const NOW = new Date(2026, 11, 17, 12).getTime();

function item(id: string, patch: Partial<StandItem> = {}): StandItem {
	return {
		hostId: "local",
		projectId: "p",
		projectName: "P",
		sessionId: "o",
		id,
		group: "you",
		title: id,
		detail: "",
		who: "",
		link: "",
		options: [],
		command: "",
		confirm: false,
		answer: "",
		createdAt: new Date(NOW).toISOString(),
		updatedAt: new Date(NOW).toISOString(),
		revision: "r1",
		unconfirmed: false,
		...patch,
	};
}

const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe("standCategory", () => {
	it.each(["decide", "test", "do", "later", "info"] as const)("keeps %s as set", (category) => {
		expect(standCategory(item("a", { category, command: "x" }))).toBe(category);
	});

	it("reads an item without a category from what it offers", () => {
		expect(standCategory(item("a", { options: [{ label: "Yes", recommended: false }], command: "x" }))).toBe("decide");
		expect(standCategory(item("a", { command: "gh auth login" }))).toBe("do");
		expect(standCategory(item("a", { link: "https://example.com" }))).toBe("info");
		expect(standCategory(item("a"))).toBe("info");
	});

	it("treats a notify-user question as a decision", () => {
		expect(standCategory(item("waiting.o"))).toBe("decide");
	});

	it("does not trust a category this build does not know", () => {
		expect(standCategory(item("a", { category: "urgent" as StandItem["category"], command: "x" }))).toBe("do");
	});
});

describe("dedupeStandItems", () => {
	it("shows the newest of items with the same title, whatever its case and punctuation", () => {
		const entries = dedupeStandItems(
			sortStandItems([
				item("old", { category: "test", title: "Merge the export?", sessionId: "a", updatedAt: ago(DAY) }),
				item("new", { category: "test", title: "  merge   the EXPORT ", sessionId: "b", projectId: "q" }),
			]),
		);
		expect(entries.map(({ item, duplicates }) => [item.id, duplicates.map((each) => each.id)])).toEqual([["new", ["old"]]]);
	});

	it("joins items with the same link", () => {
		const entries = dedupeStandItems([
			item("a", { link: "https://github.com/o/r/pull/4" }),
			item("b", { link: "https://github.com/o/r/pull/4/" }),
			item("c", { link: "https://github.com/o/r/pull/5" }),
		]);
		expect(entries.map(({ item, duplicates }) => [item.id, duplicates.map((each) => each.id)])).toEqual([["a", ["b"]], ["c", []]]);
	});

	it("does not treat two items without a link as the same", () => {
		expect(dedupeStandItems([item("a"), item("b")])).toHaveLength(2);
	});

	it("keeps what waits on the user apart from what runs elsewhere", () => {
		expect(dedupeStandItems([item("a", { title: "Release" }), item("b", { title: "Release", group: "others" })])).toHaveLength(2);
	});

	it("never hides a decision behind a newer item of another section", () => {
		const link = "https://github.com/o/r/pull/4";
		const items = sortStandItems([
			item("news", { category: "info", link }),
			item("merge", { category: "decide", link, updatedAt: ago(DAY) }),
		]);
		expect(dedupeStandItems(items).map(({ item }) => item.id)).toEqual(["news", "merge"]);
		expect(standWaitingCount({ items, auto: [] })).toBe(1);
	});

	it("never groups decisions, and counts each of them", () => {
		const items = [
			item("here", { category: "decide", title: "Merge?", link: "https://github.com/o/r/pull/4" }),
			item("same", { category: "decide", title: "Merge?", link: "https://github.com/o/r/pull/4" }),
			item("project", { category: "decide", title: "Merge?", projectId: "q" }),
			item("computer", { category: "decide", title: "Merge?", hostId: "box" as StandItem["hostId"] }),
		];
		const entries = dedupeStandItems(items);
		expect(entries).toEqual(items.map((each) => ({ item: each, duplicates: [] })));
		expect(standWaitingCount({ items, auto: [] })).toBe(4);
	});

	it("does not fold an open item into one whose answer may not have arrived", () => {
		const items = sortStandItems([
			item("unconfirmed", { title: "Merge?", answer: "Yes", answeredAt: ago(0), unconfirmed: true }),
			item("open", { category: "info", title: "Merge?", updatedAt: ago(DAY) }),
		]);
		expect(dedupeStandItems(items)).toHaveLength(2);
	});

	it("never hides an open item behind an answered one", () => {
		const entries = dedupeStandItems(
			sortStandItems([
				item("answered", { title: "Merge?", answer: "Yes", answeredAt: ago(0) }),
				item("open", { title: "Merge?", updatedAt: ago(DAY) }),
			]),
		);
		expect(entries.map(({ item }) => item.id)).toEqual(["open", "answered"]);
	});

	it("leaves the items themselves untouched", () => {
		const items = [item("a", { title: "Same" }), item("b", { title: "Same" })];
		dedupeStandItems(items);
		expect(items.map((each) => each.id)).toEqual(["a", "b"]);
	});
});

describe("stale and due", () => {
	it("is stale after three days without an update", () => {
		expect(isStandItemStale(item("a", { updatedAt: ago(3 * DAY - 1000) }), NOW)).toBe(false);
		expect(isStandItemStale(item("a", { updatedAt: ago(3 * DAY) }), NOW)).toBe(true);
	});

	it("counts the three days from when the user last kept it", () => {
		expect(isStandItemStale(item("a", { updatedAt: ago(9 * DAY), keptAt: ago(DAY) }), NOW)).toBe(false);
		expect(isStandItemStale(item("a", { updatedAt: ago(9 * DAY), keptAt: ago(3 * DAY) }), NOW)).toBe(true);
	});

	it("is not stale once answered", () => {
		expect(isStandItemStale(item("a", { updatedAt: ago(9 * DAY), answeredAt: ago(0), answer: "Yes" }), NOW)).toBe(false);
	});

	it("waits for a later item's date until three days before it", () => {
		const later = (due: string) => item("a", { category: "later", due, updatedAt: ago(30 * DAY) });
		expect(isStandAwaitingDue(later("2026-12-21"), NOW)).toBe(true);
		expect(isStandAwaitingDue(later("2026-12-20"), NOW)).toBe(false);
		expect(isStandAwaitingDue(later("2027-03-15"), NOW)).toBe(true);
		expect(isStandItemStale(later("2027-03-15"), NOW)).toBe(false);
	});

	it("counts a dated item's idle days from its date", () => {
		const later = (due: string) => item("a", { category: "later", due, updatedAt: ago(30 * DAY) });
		expect(isStandItemStale(later("2026-12-16"), NOW)).toBe(false);
		expect(isStandItemStale(later("2026-12-10"), NOW)).toBe(true);
	});

	it("only holds back items of the later section", () => {
		expect(isStandAwaitingDue(item("a", { category: "do", due: "2027-03-15" }), NOW)).toBe(false);
	});

	it("treats a later item without a date like any other", () => {
		expect(isStandAwaitingDue(item("a", { category: "later" }), NOW)).toBe(false);
		expect(isStandItemStale(item("a", { category: "later", updatedAt: ago(4 * DAY) }), NOW)).toBe(true);
	});
});

describe("pickStandNow", () => {
	const pick = (items: StandItem[], derived = false) => {
		const picked = pickStandNow(dedupeStandItems(items), NOW, derived);
		return picked === "derived" || picked === undefined ? picked : picked.item.id;
	};

	it("prefers a decision, then a test, then something to do", () => {
		const items = [item("do", { category: "do" }), item("test", { category: "test" }), item("decide", { category: "decide" })];
		expect(pick(items)).toBe("decide");
		expect(pick(items.slice(0, 2))).toBe("test");
		expect(pick(items.slice(0, 1))).toBe("do");
	});

	it("never picks something set aside, informational, answered or running elsewhere", () => {
		expect(
			pick([
				item("later", { category: "later" }),
				item("info", { category: "info" }),
				item("answered", { category: "decide", answer: "Yes", answeredAt: ago(0) }),
				item("others", { group: "others" }),
			]),
		).toBeUndefined();
	});

	it("puts a derived decision before a test, and after a stored decision", () => {
		expect(pick([item("test", { category: "test" })], true)).toBe("derived");
		expect(pick([item("decide", { category: "decide" })], true)).toBe("decide");
	});

	it("takes a fresh item before a stale one", () => {
		expect(pick([item("stale", { category: "decide", updatedAt: ago(5 * DAY) }), item("fresh", { category: "decide" })])).toBe("fresh");
		expect(pick([item("stale", { category: "decide", updatedAt: ago(5 * DAY) })])).toBe("stale");
	});
});

describe("standWaitingCount", () => {
	const auto = (kind: StandAutoItem["kind"], group: StandAutoItem["group"] = "you") =>
		({ hostId: "local", kind, group, projectId: "p", projectName: "P", sessionId: "s", key: kind, title: kind, detail: "", who: "", status: "", review: "" }) as StandAutoItem;

	it("counts only the decide section", () => {
		const items = [
			item("a", { category: "decide" }),
			item("waiting.o"),
			item("b", { category: "test" }),
			item("c", { category: "do" }),
			item("d", { category: "later" }),
			item("e", { category: "info" }),
			item("f", { category: "decide", answer: "Yes", answeredAt: ago(0) }),
		];
		expect(standWaitingCount({ items, auto: [] })).toBe(2);
	});

	it("counts derived decisions, with live workers in place of the Stand's", () => {
		const derived = [auto("worker"), auto("autopilot_parked"), auto("worker", "others")];
		expect(standWaitingCount({ items: [], auto: derived })).toBe(2);
		expect(standWaitingCount({ items: [], auto: derived }, 3)).toBe(4);
	});
});

describe("keeping an item on a computer too old to keep items", () => {
	const host = "studio" as HostId;
	const old = item("tls", { hostId: host, updatedAt: "2020-01-01T00:00:00Z" });
	const noHandler = { error: { code: "ROUTE_NOT_FOUND", message: "POST /keep has no handler" }, response: { status: 404 } };
	const fetched = async (patch: Partial<StandItem> = {}) => {
		const { hostId: _hostId, ...wire } = { ...old, ...patch };
		client.GET.mockResolvedValue({ data: { items: [wire], auto: [] }, response: { status: 200 } });
		return (await fetchStand(host)).items[0]!;
	};

	beforeEach(() => {
		window.localStorage.clear();
		client.POST.mockReset().mockResolvedValue(noHandler);
	});

	it("remembers the keep here, so the item is no longer stale after a refetch", async () => {
		expect(isStandItemStale(await fetched(), Date.now())).toBe(true);
		await keepStandItem(old);
		expect(isStandItemStale(await fetched(), Date.now())).toBe(false);
	});

	it("keeps only the version that was seen, of that item on that computer", async () => {
		await keepStandItem(old);
		expect(isStandItemStale(await fetched({ revision: "r2" }), Date.now())).toBe(true);
		expect(isStandItemStale(await fetched({ id: "other" }), Date.now())).toBe(true);
		expect(isStandItemStale(await fetched({ projectId: "q" }), Date.now())).toBe(true);
	});

	it("takes a plain 404 as a missing route too", async () => {
		client.POST.mockResolvedValue({ error: "404 page not found", response: { status: 404 } });
		await expect(keepStandItem(old)).resolves.toBeUndefined();
	});

	it("still fails when the computer knows the route and refuses", async () => {
		client.POST.mockResolvedValue({ error: { code: "STAND_ITEM_NOT_FOUND", message: "no such item" }, response: { status: 404 } });
		await expect(keepStandItem(old)).rejects.toThrow();
		expect(isStandItemStale(await fetched(), Date.now())).toBe(true);
	});
});
