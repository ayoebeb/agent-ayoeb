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

/** A text field with the focus, as while someone types. */
function focusField(): HTMLTextAreaElement {
	const field = document.createElement("textarea");
	document.body.append(field);
	field.focus();
	return field;
}

afterEach(() => {
	document.body.replaceChildren();
	vi.useRealTimers();
});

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
		focusField();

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

	/** A keyboard that is up, with the box riding on it. */
	function openKeyboard() {
		vi.useFakeTimers();
		vi.stubGlobal("innerHeight", 932);
		const root = document.createElement("html");
		const viewport = new FakeViewport();
		const stop = watchKeyboard(root, viewport as unknown as VisualViewport);
		const field = focusField();
		viewport.height = 480;
		viewport.dispatchEvent(new Event("resize"));
		vi.advanceTimersByTime(50);
		expect(root.hasAttribute("data-kb")).toBe(true);
		return { root, viewport, field, stop };
	}

	it("lets go when the field loses focus, even if the viewport never says it grew back", () => {
		const { root, field, stop } = openKeyboard();
		// iOS closed the keys but sent no resize: the viewport object still reports the short height.
		field.blur();
		vi.advanceTimersByTime(50);
		expect(root.hasAttribute("data-kb")).toBe(false);
		expect(root.style.getPropertyValue("--pwa-vv-height")).toBe("");
		stop();
	});

	it("does not treat the keyboard as open while no text field has focus", () => {
		vi.useFakeTimers();
		vi.stubGlobal("innerHeight", 932);
		const root = document.createElement("html");
		const viewport = new FakeViewport();
		const stop = watchKeyboard(root, viewport as unknown as VisualViewport);
		viewport.height = 480;
		viewport.dispatchEvent(new Event("resize"));
		vi.advanceTimersByTime(50);
		expect(root.hasAttribute("data-kb")).toBe(false);
		stop();
	});

	it("looks again late, when the viewport settles after the keys are gone", () => {
		const { root, viewport, stop } = openKeyboard();
		// The field keeps focus (so focusout is no help), the resize event was missed, and the viewport is whole again a moment later.
		viewport.height = 932;
		vi.advanceTimersByTime(1_500);
		window.dispatchEvent(new Event("orientationchange"));
		vi.advanceTimersByTime(1_500);
		expect(root.hasAttribute("data-kb")).toBe(false);
		stop();
	});

	it("checks again when the app comes back to the front", () => {
		const { root, viewport, stop } = openKeyboard();
		viewport.height = 932;
		window.dispatchEvent(new Event("pageshow"));
		vi.advanceTimersByTime(50);
		expect(root.hasAttribute("data-kb")).toBe(false);

		viewport.height = 480;
		document.dispatchEvent(new Event("visibilitychange"));
		vi.advanceTimersByTime(50);
		expect(root.hasAttribute("data-kb")).toBe(true);
		stop();
	});
});
