import { describe, expect, it } from "vitest";
import type { StandAutoItem, StandItem } from "../../renderer/lib/stand-model";
import { COMMIT_FRACTION, FLICK_SPEED, finishText, labelStrength, leftPlan, rightPlan, shortLabel, swipeVerdict } from "./deck";
import type { Wait } from "./voor-jou";

const item = (over: Record<string, unknown> = {}): Wait => {
	const stand = { hostId: "h", projectId: "kas", projectName: "Kassa", sessionId: "s", id: "q1", group: "you", category: "decide", title: "Welke provider?", detail: "", who: "", link: "", options: [], command: "", confirm: false, answer: "", createdAt: "2027-01-01T09:00:00Z", updatedAt: "2027-01-01T09:00:00Z", revision: "r1", unconfirmed: false, ...over } as unknown as StandItem;
	return { type: "item", key: `h:kas:${stand.id}`, item: stand };
};
const auto = (): Wait => ({ type: "auto", key: "h:orchestrator_input:kas:k", auto: { hostId: "h", kind: "orchestrator_input", group: "you", projectId: "kas", projectName: "Kassa", sessionId: "s", key: "k", title: "Goedkeuren?", detail: "", who: "", status: "needs_input" } as unknown as StandAutoItem });

describe("wat een veeg naar rechts doet", () => {
	it("beantwoordt met de aanbevolen keuze en noemt die", () => {
		const plan = rightPlan(item({ options: [{ label: "Stripe" }, { label: "Mollie", recommended: true }] }));
		expect(plan).toEqual({ kind: "answer", option: 1, label: "Mollie", confirm: false });
	});

	it("vraagt bij een kaart die moeilijk terug te draaien is altijd eerst 'Weet je het zeker?'", () => {
		const plan = rightPlan(item({ confirm: true, options: [{ label: "Verwijderen", recommended: true }, { label: "Laten" }] }));
		expect(plan).toMatchObject({ kind: "answer", option: 0, confirm: true });
	});

	it("opent de kaart als er keuzes zijn maar geen aanbeveling: er wordt nooit een keuze geraden", () => {
		expect(rightPlan(item({ options: [{ label: "Ja" }, { label: "Nee" }] }))).toEqual({ kind: "open", label: "Kies zelf" });
	});

	it("opent de kaart voor een vraag in woorden", () => {
		expect(rightPlan(item({ id: "waiting.kas-orch", options: [] }))).toEqual({ kind: "open", label: "Typ je antwoord" });
	});

	it("opent een test en iets zelf doen met hun stappen, ook als er een aanbevolen keuze bij staat", () => {
		expect(rightPlan(item({ category: "test", command: "npm test" }))).toMatchObject({ kind: "open", label: "Bekijk de stappen" });
		expect(rightPlan(item({ category: "do", command: "npm run build" }))).toMatchObject({ kind: "open", label: "Bekijk de stappen" });
		expect(rightPlan(item({ category: "test", options: [{ label: "Werkt", recommended: true }] })).kind).toBe("open");
		expect(rightPlan(item({ category: "do", options: [{ label: "Klaar", recommended: true }] })).kind).toBe("open");
	});

	it("opent wat het systeem zelf vraagt: er wordt niets per veeg goedgekeurd", () => {
		expect(rightPlan(auto())).toEqual({ kind: "open", label: "Openen" });
	});
});

describe("wat een veeg naar links doet", () => {
	it("bewaart een kaart voor de volgende keer", () => {
		expect(leftPlan(item())).toEqual({ kind: "postpone", label: "Volgende keer" });
	});

	it("slaat wat het systeem zelf vraagt alleen over, want dat kan niet bewaard worden", () => {
		expect(leftPlan(auto())).toEqual({ kind: "skip", label: "Nu overslaan" });
	});
});

describe("wanneer een veeg telt", () => {
	const width = 400;
	const far = width * COMMIT_FRACTION + 10;

	it("telt als de kaart ver genoeg is gesleept, ook zonder snelheid", () => {
		expect(swipeVerdict({ offset: far, velocity: 0, width })).toBe("right");
		expect(swipeVerdict({ offset: -far, velocity: 0, width })).toBe("left");
	});

	it("telt een korte, langzame veeg niet", () => {
		expect(swipeVerdict({ offset: 60, velocity: 80, width })).toBe("stay");
		expect(swipeVerdict({ offset: -60, velocity: -80, width })).toBe("stay");
	});

	it("telt een worp in de richting van de veeg, ook over een korte afstand", () => {
		expect(swipeVerdict({ offset: 40, velocity: FLICK_SPEED + 100, width })).toBe("right");
		expect(swipeVerdict({ offset: -40, velocity: -(FLICK_SPEED + 100), width })).toBe("left");
	});

	it("telt een worp niet als de vinger net terugtrekt, of als er bijna niets versleept is", () => {
		expect(swipeVerdict({ offset: 200, velocity: -900, width })).toBe("stay");
		expect(swipeVerdict({ offset: 10, velocity: 900, width })).toBe("stay");
	});

	it("laat het label duidelijker worden naarmate de kaart verder gaat", () => {
		expect(labelStrength(0, width)).toBe(0);
		expect(labelStrength(20, width)).toBeGreaterThan(0);
		expect(labelStrength(20, width)).toBeLessThan(labelStrength(80, width));
		expect(labelStrength(width, width)).toBe(1);
		expect(labelStrength(-width, width)).toBe(1);
	});
});

describe("het einde", () => {
	it("zegt rustig wat er gedaan is, zonder nullen", () => {
		expect(finishText({ done: 4, later: 3, skipped: 0 }).title).toBe("Klaar. 4 gedaan, 3 voor de volgende keer");
		expect(finishText({ done: 2, later: 0, skipped: 0 }).title).toBe("Klaar. 2 gedaan");
		expect(finishText({ done: 0, later: 0, skipped: 0 }).title).toBe("Klaar.");
	});

	it("telt overgeslagen kaarten bij de volgende keer en zegt dat ze blijven staan", () => {
		const text = finishText({ done: 1, later: 1, skipped: 2 });
		expect(text.title).toBe("Klaar. 1 gedaan, 3 voor de volgende keer");
		expect(text.note).toMatch(/blijft op Voor jou staan/);
	});

	it("kapt een lang label af, zodat de kaart niet uit zijn voegen barst", () => {
		expect(shortLabel("Ja")).toBe("Ja");
		const long = shortLabel("Ja, verstuur de hele lange uitnodiging naar alle mensen op de lijst");
		expect(long.length).toBeLessThanOrEqual(34);
		expect(long.endsWith("…")).toBe(true);
	});
});
