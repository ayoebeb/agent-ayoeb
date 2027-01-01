import { describe, expect, it } from "vitest";
import type { ConversationMessage } from "./api";
import { explanationOf } from "./explanation";

const msg = (sequence: number, role: "user" | "assistant", text: string, turnId: string, extra: Partial<ConversationMessage> = {}): ConversationMessage =>
	({ kind: "message", id: `m${sequence}`, sequence, revision: 1, role, origin: "provider", text, editAvailable: false, streaming: false, createdAt: `2027-01-01T10:0${sequence}:00Z`, turnId, ...extra }) as ConversationMessage;

describe("de uitleg achter een kaart", () => {
	const at = Date.parse("2027-01-01T10:05:00Z");

	it("is het laatste antwoord van de beurt die de kaart schreef, en niets van andere beurten", () => {
		const messages = [msg(1, "user", "Wat kost het?", "t1"), msg(2, "assistant", "Even kijken.", "t1"), msg(3, "assistant", "Mollie is goedkoper.", "t1"), msg(4, "assistant", "Iets anders.", "t2")];
		expect(explanationOf(messages, "t1", at)).toBe("Mollie is goedkoper.");
		expect(explanationOf(messages, "t2", at)).toBe("Iets anders.");
	});

	it("neemt bij een beurt die nog loopt het antwoord dat er al stond toen de kaart werd geschreven", () => {
		const messages = [msg(1, "assistant", "Eerste antwoord.", "t1"), msg(7, "assistant", "Tweede, nog bezig", "t1", { streaming: true, createdAt: "2027-01-01T10:09:00Z" })];
		expect(explanationOf(messages, "t1", at)).toBe("Eerste antwoord.");
	});

	it("is leeg als de beurt geen antwoord heeft of niet gevonden is", () => {
		expect(explanationOf([msg(1, "user", "Vraag", "t1"), msg(2, "assistant", "   ", "t1")], "t1", at)).toBe("");
		expect(explanationOf([msg(1, "assistant", "Antwoord", "t9")], "t1", at)).toBe("");
		expect(explanationOf([], "t1", at)).toBe("");
	});
});
