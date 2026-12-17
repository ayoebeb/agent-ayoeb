import { describe, expect, it } from "vitest";
import type { ConversationItem, ConversationTurn } from "../../types/conversation";
import { turnExplanation } from "./turn-navigation";

const time = (minute: number) => `2026-11-30T11:${String(minute).padStart(2, "0")}:00Z`;
const AT = Date.parse(time(30));

const turn = (state = "completed") => [{ id: "t1", state, requestedAt: time(10) }] as unknown as ConversationTurn[];
const message = (minute: number, role: string, text: string) =>
	({ id: `m${minute}`, kind: "message", role, text, turnId: "t1", sequence: minute, createdAt: time(minute) }) as unknown as ConversationItem;
const activity = (minute: number, detail: object) =>
	({ id: `a${minute}`, kind: "activity", activityKind: "command", summary: "", detail, turnId: "t1", sequence: minute, createdAt: time(minute) }) as unknown as ConversationItem;
const prompt = message(10, "user", "Status?");
const explain = (items: ConversationItem[], state?: string) => turnExplanation({ items, turns: turn(state) }, "t1", AT);

describe("turnExplanation", () => {
	it("is the closing reply, without what was said while working", () => {
		const items = [prompt, message(11, "assistant", "Let me look."), activity(12, { command: "git log" }), message(13, "assistant", "All merged.")];
		expect(explain(items)).toEqual({ text: "All merged.", whole: true });
	});

	it("keeps the answer written before the card was filed", () => {
		const items = [prompt, message(11, "assistant", "The export is ready."), activity(12, { command: "ao stand set x" }), message(13, "assistant", "Filed.")];
		expect(explain(items).text).toBe("The export is ready.\n\nFiled.");
	});

	it("takes the part of a steered turn in which the card was written", () => {
		const items = [prompt, message(11, "assistant", "First answer."), activity(20, { event: "steer" }), message(25, "assistant", "Second answer."), activity(40, { event: "steer" }), message(45, "assistant", "Third answer.")];
		expect(explain(items).text).toBe("Second answer.");
	});

	it("takes what a running turn had said when the card was written", () => {
		const items = [prompt, message(20, "assistant", "Here is why."), activity(31, { command: "go test" }), message(35, "assistant", "Still testing.")];
		expect(explain(items, "running").text).toBe("Here is why.");
	});

	it("is not whole while the turn, or its start, can be in an older page", () => {
		expect(explain([])).toEqual({ text: "", whole: false });
		expect(explain([message(13, "assistant", "All merged.")])).toEqual({ text: "All merged.", whole: false });
		expect(turnExplanation({ items: [prompt], turns: [] }, "t1", AT)).toEqual({ text: "", whole: false });
	});
});
