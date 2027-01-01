import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { StandAutoItem, StandData, StandItem } from "../../renderer/lib/stand-model";
import { buildVoorJou, waitCount } from "./voor-jou";

// The daemon counts what waits on the owner for the number on a notification's
// app icon; this phone counts it for the tab. Both read the same cases, so the
// badge and the tab cannot disagree unseen. The Go side is
// backend/internal/service/stand/waiting_count_parity_test.go.

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, "../../../../backend/internal/service/stand/testdata/waiting_count_cases.json"), "utf8")) as {
	cases: { name: string; now?: string; items: Record<string, unknown>[]; derivedWaits: number; expected: number }[];
};

// The cases are written in UTC days, and a card put off returns on the next local day: count in UTC.
process.env.TZ = "UTC";
const DEFAULT_NOW = "2027-01-01T13:00:00Z";

const stand = (raw: Record<string, unknown>): StandItem =>
	({
		hostId: "h", projectId: "p", projectName: "P", sessionId: "s", category: "", detail: "", who: "", link: "", options: [], command: "", confirm: false, answer: "",
		createdAt: "2027-01-01T09:00:00Z", revision: "r", unconfirmed: false, ...raw,
	}) as unknown as StandItem;

const derived = (index: number): StandAutoItem =>
	({ hostId: "h", kind: "orchestrator_input", group: "you", projectId: "p", projectName: "P", sessionId: "s", key: `k${index}`, title: "", detail: "", who: "", status: "needs_input", since: "2027-01-01T09:00:00Z" }) as unknown as StandAutoItem;

describe("what waits on you is counted the same by the phone and by the daemon", () => {
	it("has cases to compare", () => expect(fixture.cases.length).toBeGreaterThanOrEqual(5));
	for (const testCase of fixture.cases) {
		it(testCase.name, () => {
			const data: StandData = { items: testCase.items.map(stand), auto: Array.from({ length: testCase.derivedWaits }, (_, index) => derived(index)) };
			expect(waitCount(buildVoorJou({ data, now: Date.parse(testCase.now ?? DEFAULT_NOW), hidden: new Set() }))).toBe(testCase.expected);
		});
	}
});
