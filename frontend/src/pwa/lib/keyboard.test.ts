import { afterEach, describe, expect, it, vi } from "vitest";
import { keyboardHeight, watchKeyboard } from "./keyboard";

afterEach(() => vi.unstubAllGlobals());

describe("keyboardHeight", () => {
	it("is what the visual viewport lost at the bottom", () => {
		expect(keyboardHeight({ height: 480, offsetTop: 0 }, 932)).toBe(452);
		// the page was scrolled up to keep the field in view: the keys are what is left below
		expect(keyboardHeight({ height: 480, offsetTop: 100 }, 932)).toBe(352);
	});
	it("is nothing for a toolbar that came and went", () => {
		expect(keyboardHeight({ height: 900, offsetTop: 0 }, 932)).toBe(0);
	});
	it("is nothing for a pinch-zoomed page without a keyboard", () => {
		// zoom 1.5x: the visual viewport is innerHeight / scale tall
		expect(keyboardHeight({ height: 932 / 1.5, offsetTop: 0, scale: 1.5 }, 932)).toBe(0);
		expect(keyboardHeight({ height: 932 / 3, offsetTop: 200, scale: 3 }, 932)).toBe(0);
	});
});

class FakeViewport extends EventTarget {
	height = 932;
	offsetTop = 0;
	scale = 1;
}

describe("watchKeyboard", () => {
	it("marks the page while the keyboard is up, with the visible area, and clears it after", () => {
		vi.stubGlobal("innerHeight", 932);
		const queued: (() => void)[] = [];
		vi.stubGlobal("requestAnimationFrame", (run: () => void) => queued.push(run));
		const flush = () => queued.splice(0).forEach((run) => run());
		const root = document.createElement("html");
		const viewport = new FakeViewport();
		const stop = watchKeyboard(root, viewport as unknown as VisualViewport);
		expect(root.hasAttribute("data-kb")).toBe(false);

		viewport.height = 480;
		viewport.offsetTop = 60;
		viewport.dispatchEvent(new Event("resize"));
		flush();
		expect(root.hasAttribute("data-kb")).toBe(true);
		expect(root.style.getPropertyValue("--pwa-vv-height")).toBe("480px");
		expect(root.style.getPropertyValue("--pwa-vv-top")).toBe("60px");

		viewport.height = 932;
		viewport.offsetTop = 0;
		viewport.dispatchEvent(new Event("resize"));
		flush();
		expect(root.hasAttribute("data-kb")).toBe(false);
		expect(root.style.getPropertyValue("--pwa-vv-height")).toBe("");
		stop();
	});

	it("does not mistake pinch-zoom for a keyboard", () => {
		vi.stubGlobal("innerHeight", 932);
		const queued: (() => void)[] = [];
		vi.stubGlobal("requestAnimationFrame", (run: () => void) => queued.push(run));
		const flush = () => queued.splice(0).forEach((run) => run());
		const root = document.createElement("html");
		const viewport = new FakeViewport();
		const stop = watchKeyboard(root, viewport as unknown as VisualViewport);
		viewport.scale = 1.5;
		viewport.height = 932 / 1.5;
		viewport.dispatchEvent(new Event("resize"));
		flush();
		expect(root.hasAttribute("data-kb")).toBe(false);
		expect(root.style.getPropertyValue("--pwa-vv-height")).toBe("");
		stop();
	});

	it("does nothing, and costs nothing, where there is no visual viewport", () => {
		const root = document.createElement("html");
		const stop = watchKeyboard(root, undefined);
		expect(root.hasAttribute("data-kb")).toBe(false);
		stop();
	});
});
