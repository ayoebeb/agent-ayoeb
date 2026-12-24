import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installPress, pressableAt } from "./press";

let stop: () => void;
beforeEach(() => {
	document.body.innerHTML = `<button id="b"><span id="inner">Go</span></button><button id="off" disabled>No</button><a id="link" href="#x">Link</a><p id="text">Words</p>`;
	stop = installPress();
});
afterEach(() => stop());

const fire = (target: string, type: string) => document.getElementById(target)!.dispatchEvent(new Event(type, { bubbles: true }));
const pressed = (id: string) => document.getElementById(id)!.hasAttribute("data-pressed");

describe("press feedback", () => {
	it("shows on the very first touch, on the control even when the finger lands on something inside it", () => {
		fire("inner", "pointerdown");
		expect(pressed("b")).toBe(true);
	});

	it("goes when the finger lifts, and when a scroll takes the touch over", () => {
		fire("b", "pointerdown");
		fire("b", "pointerup");
		expect(pressed("b")).toBe(false);
		fire("link", "pointerdown");
		expect(pressed("link")).toBe(true);
		fire("link", "pointercancel");
		expect(pressed("link")).toBe(false);
	});

	it("does not light a disabled control or plain text", () => {
		fire("off", "pointerdown");
		fire("text", "pointerdown");
		expect(pressed("off")).toBe(false);
		expect(pressed("text")).toBe(false);
		expect(pressableAt(document.getElementById("text"))).toBeNull();
	});

	it("is never left on two controls at once", () => {
		fire("b", "pointerdown");
		fire("link", "pointerdown");
		expect(pressed("b")).toBe(false);
		expect(pressed("link")).toBe(true);
	});
});
