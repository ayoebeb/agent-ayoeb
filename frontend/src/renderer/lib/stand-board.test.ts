import { beforeEach, describe, expect, it } from "vitest";
import type { StandAutoItem, StandItem } from "./stand";
import {
	buildStandBoard,
	recordStandDone,
	standColumn,
	standColumnCount,
	standDoneThisWeek,
	standPrimary,
	standProjectDot,
	standProjects,
	STAND_COLUMNS,
} from "./stand-board";

const NOW = Date.parse("2026-12-21T12:00:00Z");
const item = (id: string, over: Partial<StandItem> = {}): StandItem => ({
	hostId: "local",
	projectId: "p",
	projectName: "Mercury",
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
	...over,
});
const auto = (key: string, over: Partial<StandAutoItem> = {}): StandAutoItem =>
	({ hostId: "local", kind: "worker", group: "you", key, projectId: "p", projectName: "Mercury", sessionId: key, title: key, detail: "", who: "", status: "needs_input", review: "", ...over }) as StandAutoItem;

describe("standColumn", () => {
	it("maps each category of what waits on the user to its column, and what waits on others to its own", () => {
		expect(standColumn(item("a", { category: "decide" }))).toBe("decide");
		expect(standColumn(item("b", { category: "test" }))).toBe("test");
		expect(standColumn(item("c", { category: "do" }))).toBe("do");
		expect(standColumn(item("d", { category: "later" }))).toBe("later");
		expect(standColumn(item("e", { group: "others" }))).toBe("others");
		expect(standColumn(item("f", { group: "others", category: "decide" }))).toBe("others");
	});

	it("makes info no column", () => {
		expect(standColumn(item("g", { category: "info" }))).toBe("info");
		expect(STAND_COLUMNS).toEqual(["decide", "test", "do", "others", "later"]);
	});

	it("reads an item without a category from what it offers", () => {
		expect(standColumn(item("h", { options: [{ label: "Yes", recommended: false }] }))).toBe("decide");
		expect(standColumn(item("i", { command: "npm test" }))).toBe("do");
		expect(standColumn(item("j"))).toBe("info");
	});
});

describe("buildStandBoard", () => {
	const items = [
		item("decide-1", { category: "decide" }),
		item("test-1", { category: "test" }),
		item("do-1", { category: "do", projectId: "v", projectName: "Venus" }),
		item("later-1", { category: "later" }),
		item("ci", { group: "others" }),
		item("disk", { category: "info" }),
	];

	it("puts every item in its column and the info items in the bar", () => {
		const model = buildStandBoard({ items, auto: [], now: NOW });
		expect(Object.fromEntries(STAND_COLUMNS.map((column) => [column, model.columns[column].map((entry) => entry.item.id)]))).toEqual({
			decide: ["decide-1"],
			test: ["test-1"],
			do: ["do-1"],
			others: ["ci"],
			later: ["later-1"],
		});
		expect(model.info.map((each) => each.id)).toEqual(["disk"]);
	});

	it("narrows everything to one project", () => {
		const model = buildStandBoard({ items, auto: [auto("w", { projectId: "v" })], now: NOW, projectKey: "local:v" });
		expect(model.columns.do.map((entry) => entry.item.id)).toEqual(["do-1"]);
		expect(model.columns.decide).toEqual([]);
		expect(model.info).toEqual([]);
		expect(model.derived.decide.map((each) => each.key)).toEqual(["w"]);
		expect(buildStandBoard({ items, auto: [auto("w", { projectId: "v" })], now: NOW, projectKey: "local:p" }).derived.decide).toEqual([]);
	});

	it("lists the projects with something on the Stand, by name", () => {
		expect(standProjects(items, [auto("w", { hostId: "box", projectId: "z", projectName: "Apollo" })])).toEqual([
			{ key: "box:z", name: "Apollo" },
			{ key: "local:p", name: "Mercury" },
			{ key: "local:v", name: "Venus" },
		]);
		expect(standProjectDot("local:p")).toBe(standProjectDot("local:p"));
	});

	it("marks the first decision to do now, else the first thing to test, else to do", () => {
		const both = buildStandBoard({ items, auto: [], now: NOW });
		expect(both.nowKey).toBe("local:p:decide-1");
		const noDecision = buildStandBoard({ items: items.filter((each) => each.id !== "decide-1"), auto: [], now: NOW });
		expect(noDecision.nowKey).toBe("local:p:test-1");
		const onlyDo = buildStandBoard({ items: [item("later-1", { category: "later" }), item("do-1", { category: "do" })], auto: [], now: NOW });
		expect(onlyDo.nowKey).toBe("local:p:do-1");
	});

	it("marks nothing when only a derived decision waits, so no card claims it", () => {
		expect(buildStandBoard({ items: [], auto: [auto("w")], now: NOW }).nowKey).toBeUndefined();
	});

	it("never groups decisions, but groups the same thing to do into one card", () => {
		const model = buildStandBoard({
			items: [
				item("d1", { category: "decide", title: "Merge it?" }),
				item("d2", { category: "decide", title: "Merge it?" }),
				item("t1", { category: "test", title: "Try it" }),
				item("t2", { category: "test", title: "Try it" }),
			],
			auto: [],
			now: NOW,
		});
		expect(model.columns.decide).toHaveLength(2);
		expect(model.columns.test).toHaveLength(1);
		expect(model.columns.test[0]!.duplicates).toHaveLength(1);
	});

	it("keeps a card in the column it was held in, whatever its category becomes", () => {
		const moved = item("moved", { category: "test" });
		const model = buildStandBoard({ items: [moved], auto: [], now: NOW, held: new Map([["local:p:moved", "decide" as const]]) });
		expect(model.columns.decide.map((entry) => entry.item.id)).toEqual(["moved"]);
		expect(model.columns.test).toEqual([]);
		expect(model.nowKey).toBeUndefined();
	});

	it("counts a column by what still waits, and a derived decision with the decisions", () => {
		const model = buildStandBoard({
			items: [item("open", { category: "decide" }), item("sent", { category: "decide", answeredAt: new Date(NOW).toISOString(), answer: "Yes" })],
			auto: [auto("w")],
			now: NOW,
		});
		expect(standColumnCount(model, "decide")).toBe(2);
		expect(model.columns.decide).toHaveLength(2);
	});

	it("says it is empty only when nothing at all is there", () => {
		expect(buildStandBoard({ items: [], auto: [], now: NOW }).empty).toBe(true);
		expect(buildStandBoard({ items: [item("disk", { category: "info" })], auto: [], now: NOW }).empty).toBe(false);
		expect(buildStandBoard({ items: [], auto: [auto("w", { group: "others" })], now: NOW }).empty).toBe(false);
	});
});

describe("standPrimary", () => {
	it("is the recommended option, else the first, else what the item offers", () => {
		expect(standPrimary(item("a", { options: [{ label: "No", recommended: false }, { label: "Yes", recommended: true }] }))).toEqual({ kind: "option", label: "Yes" });
		expect(standPrimary(item("b", { options: [{ label: "First", recommended: false }, { label: "Second", recommended: false }] }))).toEqual({ kind: "option", label: "First" });
		expect(standPrimary(item("waiting.o"))).toEqual({ kind: "reply" });
		expect(standPrimary(item("c", { command: "npm test" }))).toEqual({ kind: "copy" });
		expect(standPrimary(item("d", { link: "https://x.test" }))).toEqual({ kind: "link" });
		expect(standPrimary(item("e", { category: "info" }))).toEqual({ kind: "dismiss" });
		expect(standPrimary(item("f", { category: "do" }))).toEqual({ kind: "done" });
		expect(standPrimary(item("g", { group: "others" }))).toEqual({ kind: "none" });
	});
});

describe("done this week", () => {
	beforeEach(() => window.localStorage.clear());

	it("counts what was finished in the last 7 days, once each, and forgets older", () => {
		const a = item("a");
		recordStandDone(a, NOW - 8 * 86_400_000);
		recordStandDone(item("b"), NOW - 3 * 86_400_000);
		recordStandDone(item("b"), NOW - 3 * 86_400_000 + 1000);
		expect(standDoneThisWeek([], NOW)).toBe(1);
	});

	it("counts the answered items still on the board too, without counting them twice", () => {
		const sent = item("sent", { answeredAt: new Date(NOW - 3600_000).toISOString(), answer: "Yes" });
		recordStandDone(sent, NOW - 3600_000);
		expect(standDoneThisWeek([sent, item("open")], NOW)).toBe(1);
		expect(standDoneThisWeek([sent, item("sent2", { answeredAt: new Date(NOW).toISOString(), answer: "No" })], NOW)).toBe(2);
	});
});
