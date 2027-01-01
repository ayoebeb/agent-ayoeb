import { describe, expect, it } from "vitest";
import type { StandData, StandItem } from "../../renderer/lib/stand-model";
import { accountName, highestUse, resetText, windowName } from "./accounts";
import { buildVoorJou, isSetAside, startOfNextDay, waitCount } from "./voor-jou";
import { projectColor, projectLetter } from "./projects";
import { isNewSince, markSeen, resetSeen, useSeen } from "./seen";
import { isFinished, statusText, statusTone } from "./status";
import { clock, dayLabel, dayText, running } from "./time";
import { renderHook } from "@testing-library/react";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const item = (over: Partial<StandItem> = {}): StandItem =>
	({ hostId: "h", projectId: "kas", projectName: "Kassa", sessionId: "s", id: "q", group: "you", category: "decide", title: "Vraag", detail: "", who: "", link: "", options: [{ label: "Ja", recommended: true }], command: "", confirm: false, answer: "", createdAt: "2026-12-22T11:00:00Z", updatedAt: "2026-12-22T11:00:00Z", revision: "r", unconfirmed: false, ...over }) as StandItem;
const data = (items: StandItem[]): StandData => ({ items, auto: [] });

describe("wat er op Voor jou komt", () => {
	it("zet wat op jou wacht vooraan, vers voor oud, en wat is beantwoord niet meer", () => {
		const old = item({ id: "oud", updatedAt: "2026-12-01T11:00:00Z", createdAt: "2026-12-01T11:00:00Z" });
		const fresh = item({ id: "vers" });
		const done = item({ id: "klaar", answeredAt: "2026-12-22T11:30:00Z" });
		const board = buildVoorJou({ data: data([old, fresh, done]), now: NOW, hidden: new Set() });
		expect(board.waits.map((wait) => wait.type === "item" && wait.item.id)).toEqual(["vers", "oud"]);
		expect(waitCount(board)).toBe(2);
	});

	it("laat een weggezet ding onder Later staan, tot er iets nieuws komt", () => {
		const aside = item({ id: "a", keptAt: "2026-12-22T11:30:00Z" });
		expect(isSetAside(aside, NOW)).toBe(true);
		expect(isSetAside(item({ id: "b", keptAt: "2026-12-22T10:00:00Z" }), NOW)).toBe(false);
		const board = buildVoorJou({ data: data([aside]), now: NOW, hidden: new Set() });
		expect(board.waits).toHaveLength(0);
		expect(board.later.map((entry) => entry.id)).toEqual(["a"]);
	});

	it("verbergt even wat net is beantwoord en nog kan worden teruggehaald", () => {
		const shown = buildVoorJou({ data: data([item({ id: "a" })]), now: NOW, hidden: new Set() });
		expect(shown.waits).toHaveLength(1);
		const hidden = buildVoorJou({ data: data([item({ id: "a" })]), now: NOW, hidden: new Set(["h:kas:a"]) });
		expect(hidden.waits).toHaveLength(0);
	});

	it("zet berichten zonder vraag onder Ter info en wat op een ander wacht onder 'others'", () => {
		const info = item({ id: "i", category: "info", options: [] });
		const other = item({ id: "o", group: "others" });
		const board = buildVoorJou({ data: data([info, other]), now: NOW, hidden: new Set() });
		expect(board.info.map((entry) => entry.id)).toEqual(["i"]);
		expect(board.others).toHaveLength(1);
		expect(board.waits).toHaveLength(0);
	});

	it("is leeg zonder gegevens", () => {
		expect(buildVoorJou({ data: undefined, now: NOW, hidden: new Set() })).toEqual({ waits: [], later: [], info: [], others: [] });
	});
});

describe("accounts en limieten", () => {
	it("noemt een limiet zoals je hem leest", () => {
		expect(windowName({ id: "5h", label: "x", durationMinutes: 300 })).toBe("Per 5 uur");
		expect(windowName({ id: "7d", label: "x", durationMinutes: 10_080 })).toBe("Per week");
		expect(windowName({ id: "weekly", label: "Weekly" })).toBe("Per week");
		expect(windowName({ id: "iets", label: "Eigen" })).toBe("Eigen");
	});

	it("pakt het hoogste verbruik en nummert accounts van dezelfde soort", () => {
		expect(highestUse({ limits: { windows: [{ id: "a", label: "a", usedPercent: 12.4 }, { id: "b", label: "b", usedPercent: 61.6 }] } as never })).toBe(62);
		expect(highestUse({ limits: undefined })).toBeUndefined();
		expect(accountName({ provider: "claude", email: "x" }, 1, 2)).toBe("Claude, account 2");
		expect(accountName({ provider: "codex", email: "x" }, 0, 1)).toBe("Codex");
	});

	it("zegt wanneer een limiet weer vol is", () => {
		expect(resetText(undefined)).toBe("");
		expect(resetText({ resetsAt: "nonsens" })).toBe("");
		expect(resetText({ resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() })).toMatch(/^Opnieuw vol op \w+ om \d/);
	});
});

describe("kleine hulpjes", () => {
	it("kleurt en tekent een project altijd hetzelfde", () => {
		expect(projectColor("kas")).toBe(projectColor("kas"));
		expect(projectLetter("  reisplanner")).toBe("R");
		expect(projectLetter("")).toBe("?");
	});

	it("vertaalt de stand van een agent naar gewone woorden", () => {
		expect(statusText({ status: "working" })).toBe("Agent werkt");
		expect(statusTone("usage_limit")).toBe("needs");
		expect(statusText({ status: "ci_failed" })).toBe("Gestopt");
		expect(isFinished("merged")).toBe(true);
		expect(isFinished("working")).toBe(false);
	});

	it("schrijft tijd kort en in het Nederlands", () => {
		expect(running("2026-12-22T11:59:50Z", NOW)).toBe("net gestart");
		expect(clock(Date.parse("2026-12-22T09:05:00"))).toMatch(/9:05|09:05/);
		expect(dayText("2026-12-24")).toMatch(/24 dec/);
		expect(dayLabel("2026-12-22T08:00:00Z", NOW)).toBe("Vandaag");
		expect(dayLabel("2026-12-21T08:00:00Z", NOW)).toBe("Gisteren");
	});
});

describe("gelezen en ongelezen", () => {
	it("telt wat vóór de eerste start was als gelezen, en wat daarna komt als nieuw tot je de chat opent", () => {
		resetSeen();
		window.localStorage.clear();
		const { result } = renderHook(() => useSeen());
		const baseline = result.current.baseline;
		expect(isNewSince(result.current, "c", baseline - 1000)).toBe(false);
		expect(isNewSince(result.current, "c", baseline + 1000)).toBe(true);
		markSeen("c", baseline + 2000);
		const after = renderHook(() => useSeen()).result.current;
		expect(isNewSince(after, "c", baseline + 1000)).toBe(false);
		expect(isNewSince(after, "andere", baseline + 1000)).toBe(true);
		resetSeen();
	});
});

describe("een kaart voor de volgende keer", () => {
	it("komt de volgende dag vanzelf terug onder wat wacht, zonder dat er iets bij is opgeslagen", () => {
		process.env.TZ = "UTC";
		const kept = item({ id: "a", keptAt: "2026-12-22T11:30:00Z" });
		const sameDay = Date.parse("2026-12-23T00:30:00Z");
		const nextDay = Date.parse("2026-12-23T05:01:00Z");
		// Een dag loopt van 05:00 tot 05:00: om middernacht komt er niets terug.
		expect(isSetAside(kept, sameDay)).toBe(true);
		expect(isSetAside(kept, nextDay)).toBe(false);
		expect(buildVoorJou({ data: data([kept]), now: sameDay, hidden: new Set() }).waits).toHaveLength(0);
		const back = buildVoorJou({ data: data([kept]), now: nextDay, hidden: new Set() });
		expect(back.waits.map((wait) => wait.type === "item" && wait.item.id)).toEqual(["a"]);
		expect(back.later).toHaveLength(0);
	});

	it("komt ook terug als de kaart veranderd is nadat hij was bewaard", () => {
		const changed = item({ id: "a", keptAt: "2026-12-22T10:00:00Z", updatedAt: "2026-12-22T11:00:00Z" });
		expect(isSetAside(changed, NOW)).toBe(false);
	});
});

describe("de dag begint om 05:00", () => {
	const at = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute).getTime();
	it("laat een kaart van laat in de avond tot 05:00 's ochtends weg, niet tot middernacht", () => {
		expect(startOfNextDay(at(1, 23, 55))).toBe(at(2, 5));
		expect(startOfNextDay(at(1, 12))).toBe(at(2, 5));
	});
	it("laat een kaart van na middernacht terugkomen om 05:00 van dezelfde dag", () => {
		expect(startOfNextDay(at(2, 0, 30))).toBe(at(2, 5));
		expect(startOfNextDay(at(2, 4, 59))).toBe(at(2, 5));
	});
	it("telt precies 05:00 al als de nieuwe dag", () => {
		expect(startOfNextDay(at(2, 5))).toBe(at(3, 5));
	});
});
