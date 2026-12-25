import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { watchKeyboard } from "./keyboard";
import { correctedHeight, watchAppHeight, type Measure } from "./viewport";

// An iPhone 14 Pro Max: 430 x 932 points, a status bar of 59.
const phone: Measure = { innerWidth: 430, innerHeight: 932, screenWidth: 430, screenHeight: 932, standalone: true };

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("correctedHeight", () => {
	it("gives the screen height when the page is a status bar (59) shorter than the screen", () => {
		expect(correctedHeight({ ...phone, innerHeight: 873, clientHeight: 873, visualHeight: 873, visualScale: 1 })).toBe(932);
	});

	it("leaves a page alone whose height is right, so nothing is pushed off screen", () => {
		expect(correctedHeight({ ...phone, clientHeight: 932, visualHeight: 932, visualScale: 1 })).toBeUndefined();
	});

	it("trusts any measure that already shows the full height", () => {
		expect(correctedHeight({ ...phone, innerHeight: 873, clientHeight: 932 })).toBeUndefined();
	});

	it("does not take a keyboard (a gap far above a status bar) for a status bar", () => {
		expect(correctedHeight({ ...phone, innerHeight: 932, visualHeight: 480, visualScale: 1 })).toBeUndefined();
		expect(correctedHeight({ ...phone, innerHeight: 500, clientHeight: 500 })).toBeUndefined();
	});

	it("corrects the short page with the keyboard open too, and leaves the right one alone", () => {
		// The keyboard shrinks only the visual viewport; the layout height decides.
		expect(correctedHeight({ ...phone, innerHeight: 873, clientHeight: 873, visualHeight: 873 - 336, visualScale: 1 })).toBe(932);
		expect(correctedHeight({ ...phone, innerHeight: 932, clientHeight: 932, visualHeight: 932 - 336, visualScale: 1 })).toBeUndefined();
	});

	it("leaves a Safari tab alone with the keyboard open, whatever the numbers", () => {
		expect(correctedHeight({ ...phone, standalone: false, innerHeight: 873, visualHeight: 873 - 336, visualScale: 1 })).toBeUndefined();
		expect(correctedHeight({ ...phone, standalone: false, innerHeight: 932, visualHeight: 932 - 336, visualScale: 1 })).toBeUndefined();
	});

	it("does not take a pinch-zoomed page for a short one", () => {
		expect(correctedHeight({ ...phone, visualHeight: 932 / 2, visualScale: 2 })).toBeUndefined();
	});

	it("leaves a Safari tab and every non-iOS window alone", () => {
		expect(correctedHeight({ ...phone, standalone: false, innerHeight: 873 })).toBeUndefined();
	});

	it("turned on its side, compares with the short side of the screen (iOS keeps reporting portrait)", () => {
		const landscape: Measure = { ...phone, innerWidth: 932, innerHeight: 430, standalone: true };
		expect(correctedHeight(landscape)).toBeUndefined();
		expect(correctedHeight({ ...landscape, innerHeight: 430 - 40 })).toBe(430);
	});
});

describe("watchAppHeight", () => {
	function fakeWindow(height: number) {
		const win = new EventTarget() as unknown as Window & { navigator: { standalone: boolean } };
		const state = { height };
		Object.defineProperties(win, {
			innerWidth: { get: () => 430 },
			innerHeight: { get: () => state.height },
			screen: { value: { width: 430, height: 932 } },
			navigator: { value: { standalone: true } },
			visualViewport: { value: undefined },
			document: { value: Object.assign(new EventTarget(), { documentElement: { get clientHeight() { return state.height; } } }) },
			setTimeout: { value: (run: () => void, ms: number) => window.setTimeout(run, ms) },
			clearTimeout: { value: (id: number) => window.clearTimeout(id) },
		});
		return { win, state };
	}

	it("sets the height at launch and clears it when the page is right again, after a turn or a return", () => {
		vi.useFakeTimers();
		const root = document.createElement("html");
		const { win, state } = fakeWindow(873);
		const stop = watchAppHeight(root, win as never);
		expect(root.style.getPropertyValue("--pwa-vh")).toBe("932px");

		// iOS fixes its own numbers later: the late check lets go.
		state.height = 932;
		vi.advanceTimersByTime(200);
		expect(root.style.getPropertyValue("--pwa-vh")).toBe("");

		// Back from the background with the short number again.
		state.height = 873;
		win.document.dispatchEvent(new Event("visibilitychange"));
		expect(root.style.getPropertyValue("--pwa-vh")).toBe("932px");

		// A turn.
		state.height = 932;
		win.dispatchEvent(new Event("orientationchange"));
		expect(root.style.getPropertyValue("--pwa-vh")).toBe("");
		stop();
	});

	it("works next to the keyboard watcher: a short page with the keyboard up has both settings, and each lets go by itself", () => {
		vi.useFakeTimers();
		vi.stubGlobal("innerHeight", 873);
		const root = document.createElement("html");
		const { win, state } = fakeWindow(873);
		const viewport = Object.assign(new EventTarget(), { height: 873, offsetTop: 0, scale: 1 });
		const stopHeight = watchAppHeight(root, win as never);
		const stopKeyboard = watchKeyboard(root, viewport as unknown as VisualViewport);
		const field = document.createElement("textarea");
		document.body.append(field);
		field.focus();

		viewport.height = 873 - 336;
		viewport.dispatchEvent(new Event("resize"));
		vi.advanceTimersByTime(50);
		expect(root.hasAttribute("data-kb")).toBe(true);
		expect(root.style.getPropertyValue("--pwa-vv-height")).toBe("537px");
		expect(root.style.getPropertyValue("--pwa-vh")).toBe("932px");

		field.blur();
		viewport.height = 873;
		state.height = 932;
		vi.advanceTimersByTime(2_000);
		expect(root.hasAttribute("data-kb")).toBe(false);
		expect(root.style.getPropertyValue("--pwa-vh")).toBe("");
		field.remove();
		stopHeight();
		stopKeyboard();
	});

	it("never sets anything where the height is right", () => {
		const root = document.createElement("html");
		const { win } = fakeWindow(932);
		const stop = watchAppHeight(root, win as never);
		expect(root.style.getPropertyValue("--pwa-vh")).toBe("");
		stop();
	});
});

describe("the stylesheet", () => {
	const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "pwa.css"), "utf8");

	it("takes the corrected height in every full-height screen: app, overlays, sheets and sign-in", () => {
		// No full-height rule uses 100dvh by itself: each reads --pwa-vh (or the keyboard's own height) first.
		const bare = [...css.matchAll(/[^\n]*\b\d+dvh[^\n]*/g)].map((match) => match[0]!.trim()).filter((line) => !/var\(--pwa-(vh|vv-height), 100dvh\)/.test(line));
		expect(bare).toEqual(["max-height: 46dvh;"]);
		for (const selector of [".pwa-app", ".pwa-overlay", ".pwa-sheet-backdrop"]) {
			const block = new RegExp(`${selector.replace(".", "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
			expect(block, selector).toMatch(/height:\s*var\(--pwa-vh/);
		}
		expect(/html,\s*body,\s*#root \{([^}]*)\}/.exec(css)?.[1]).toMatch(/height:\s*var\(--pwa-vh, 100%\)/);
	});
});
