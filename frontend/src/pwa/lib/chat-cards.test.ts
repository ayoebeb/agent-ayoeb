import { describe, expect, it } from "vitest";
import type { StandItem } from "../../renderer/lib/stand-model";
import { standItem } from "../test-pc";
import { cardsForChat, LOOSE_CARDS_SHOWN } from "./chat-cards";
import type { ConversationMessage } from "./api";
import type { Wait } from "./voor-jou";

const NOW = "2027-01-05T10:00:00Z";
const msg = (sequence: number, role: "user" | "assistant", turnId: string | undefined, text = "tekst"): ConversationMessage =>
	({ kind: "message", id: `m${sequence}`, sequence, revision: 1, role, origin: "provider", text, turnId, editAvailable: false, streaming: false, createdAt: NOW }) as ConversationMessage;
const card = (over: Record<string, unknown>): Wait => {
	const item = { hostId: "local", ...standItem({ sessionId: "orch", sourceSessionId: "orch", options: [{ label: "Ja, geef door", recommended: true }, { label: "Nee", recommended: false }], ...over }) } as unknown as StandItem;
	return { type: "item", key: `local:${item.projectId}:${item.id}`, item };
};

describe("cardsForChat", () => {
	const chat = [msg(1, "user", "t1", "Stuur de factuur door"), msg(2, "assistant", "t1", "Klaar om door te geven"), msg(3, "user", "t2", "En de factuur van december?"), msg(4, "assistant", "t2", "Die is van 3 december")];

	it("zet de knoppen onder het bericht waar de kaart bij hoort, niet onder het laatste", () => {
		const cards = cardsForChat([card({ id: "oud", title: "Factuur doorgeven?", sourceTurnId: "t1" })], "orch", chat);
		expect(cards).toHaveLength(1);
		expect(cards[0]).toMatchObject({ anchorId: "m2", buttons: true });
	});

	it("geeft twee open kaarten elk hun eigen plek", () => {
		const cards = cardsForChat([card({ id: "a", sourceTurnId: "t1" }), card({ id: "b", sourceTurnId: "t2" })], "orch", chat);
		expect(cards.map((c) => [c.item.id, c.anchorId, c.buttons])).toEqual([["a", "m2", true], ["b", "m4", true]]);
	});

	it("laat een kaart zonder bekende beurt zonder knoppen: het is niet zeker bij welk bericht hij hoort", () => {
		const cards = cardsForChat([card({ id: "a", sourceTurnId: undefined, sourceSessionId: undefined })], "orch", chat);
		expect(cards[0]).toMatchObject({ anchorId: undefined, buttons: false });
	});

	it("laat een kaart waarvan het bericht niet in beeld staat zonder knoppen", () => {
		const cards = cardsForChat([card({ id: "a", sourceTurnId: "t-weg" })], "orch", chat);
		expect(cards[0]).toMatchObject({ anchorId: undefined, buttons: false });
	});

	it("laat een kaart die in een andere chat is geschreven zonder knoppen, ook als zijn beurt toevallig dezelfde naam heeft", () => {
		const cards = cardsForChat([card({ id: "a", sessionId: "orch", sourceSessionId: "andere", sourceTurnId: "t1" })], "orch", chat);
		expect(cards[0]).toMatchObject({ anchorId: undefined, buttons: false });
	});

	it("neemt geen kaarten van een andere chat mee", () => {
		expect(cardsForChat([card({ id: "a", sessionId: "elders", sourceSessionId: "elders", sourceTurnId: "t1" })], "orch", chat)).toEqual([]);
	});

	it("zet geen knoppen bij een kaart die eerst 'Weet je het zeker?' vraagt, of die geen keuzes heeft", () => {
		const cards = cardsForChat([card({ id: "a", sourceTurnId: "t1", confirm: true }), card({ id: "b", sourceTurnId: "t1", options: [] })], "orch", chat);
		expect(cards.map((c) => [c.anchorId, c.buttons])).toEqual([["m2", false], ["m2", false]]);
	});

	it("neemt het laatste antwoord van de agent in die beurt", () => {
		const long = [msg(1, "user", "t1"), msg(2, "assistant", "t1", "eerst"), msg(3, "assistant", "t1", "en dan"), msg(4, "user", "t2")];
		expect(cardsForChat([card({ id: "a", sourceTurnId: "t1" })], "orch", long)[0]?.anchorId).toBe("m3");
	});

	it("kent een maximum aan losse kaarten onderaan", () => {
		expect(LOOSE_CARDS_SHOWN).toBe(3);
	});
});
