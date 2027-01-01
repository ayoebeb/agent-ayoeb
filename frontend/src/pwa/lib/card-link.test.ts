import { describe, expect, it } from "vitest";
import { cardKey, parseCardLink, withoutCardLink } from "./card-link";

describe("het adres in een melding", () => {
	it("noemt een kaart van de Stand", () => {
		expect(parseCardLink("?kaart=item&p=kas&i=q1")).toEqual({ kind: "item", projectId: "kas", id: "q1" });
	});

	it("noemt een afgeleide kaart, zoals een vraag van de orchestrator of een geparkeerd Autopilot-item", () => {
		expect(parseCardLink("?kaart=orchestrator_input&p=kas&i=kas-orch")).toEqual({ kind: "orchestrator_input", projectId: "kas", id: "kas-orch" });
		expect(parseCardLink("?kaart=autopilot_parked&p=kas&i=ev9")).toEqual({ kind: "autopilot_parked", projectId: "kas", id: "ev9" });
	});

	it("leest ook een heel adres en een id met vreemde tekens", () => {
		expect(parseCardLink("https://pc.example/m/?kaart=item&p=kas&i=waiting.kas-orch%20x")).toEqual({ kind: "item", projectId: "kas", id: "waiting.kas-orch x" });
	});

	it("weigert wat geen kaart noemt of een soort die niet bestaat", () => {
		expect(parseCardLink("")).toBeUndefined();
		expect(parseCardLink("?kaart=item&p=kas")).toBeUndefined();
		expect(parseCardLink("?kaart=item&i=q1")).toBeUndefined();
		expect(parseCardLink("?kaart=javascript&p=kas&i=q1")).toBeUndefined();
		expect(parseCardLink("?p=kas&i=q1")).toBeUndefined();
	});
});

describe("de sleutel van een kaart", () => {
	it("is dezelfde als die de Voor jou-schermen gebruiken", () => {
		expect(cardKey({ kind: "item", projectId: "kas", id: "q1" }, "local")).toBe("local:kas:q1");
		expect(cardKey({ kind: "orchestrator_input", projectId: "kas", id: "kas-orch" }, "local")).toBe("local:orchestrator_input:kas:kas-orch");
	});
});

describe("het adres na het openen", () => {
	it("verliest de kaart maar houdt de rest", () => {
		expect(withoutCardLink("https://pc.example/m/?kaart=item&p=kas&i=q1&x=1#top")).toBe("/m/?x=1#top");
		expect(withoutCardLink("https://pc.example/m/?kaart=item&p=kas&i=q1")).toBe("/m/");
	});
});
