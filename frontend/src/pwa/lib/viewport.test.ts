import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { watchKeyboard } from "./keyboard";
import { correctedHeight, watchAppHeight, watchPageScroll, type Measure } from "./viewport";

// An iPhone 14 Pro Max: 430 x 932 points, a status bar of 59, the page drawn behind the clock (top inset 59).
const phone: Measure = { innerWidth: 430, innerHeight: 932, screenWidth: 430, screenHeight: 932, standalone: true, safeTop: 59 };

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("correctedHeight: the states of an installed iPhone", () => {
	// [name, innerHeight, top inset, standalone, expected]
	const states: [string, number, number | undefined, boolean, number | undefined][] = [
		["the window starts below the clock: height 873, inset 0 (the owner's phone)", 873, 0, true, undefined],
		["the same, with the inset not known", 873, undefined, true, undefined],
		["drawn behind the clock with the right height: 932, inset 59", 932, 59, true, undefined],
		["drawn behind the clock but 59 short: 873, inset 59", 873, 59, true, 932],
		["inset a status bar high but the gap is another size: 873, inset 47", 873, 47, true, undefined],
		["inset within a few points of the gap: 873, inset 56", 873, 56, true, 932],
		["inset within a few points of the gap, the other way: 873, inset 62", 873, 62, true, 932],
		["inset too far from the gap: 873, inset 66", 873, 66, true, undefined],
		["a short inset (a home bar, not a clock): 873, inset 34", 873, 34, true, undefined],
		["a Safari tab: 873, inset 59", 873, 59, false, undefined],
		["a keyboard, not a status bar: 500, inset 59", 500, 59, true, undefined],
	];
	it.each(states)("%s", (_name, innerHeight, safeTop, standalone, expected) => {
		expect(correctedHeight({ ...phone, innerHeight, clientHeight: innerHeight, visualHeight: innerHeight, visualScale: 1, safeTop, standalone })).toBe(expected);
	});

	it("never corrects with the top inset 0, whatever the gap, also after a turn", () => {
		for (const innerHeight of [800, 850, 873, 890, 912]) {
			expect(correctedHeight({ ...phone, innerHeight, safeTop: 0 })).toBeUndefined();
		}
		const landscape: Measure = { ...phone, innerWidth: 932, innerHeight: 390, safeTop: 0 };
		expect(correctedHeight(landscape)).toBeUndefined();
	});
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
		// Only when a clock really is drawn over the page (an inset that equals the gap).
		expect(correctedHeight({ ...landscape, innerHeight: 430 - 40, safeTop: 40 })).toBe(430);
	});
});

describe("watchAppHeight", () => {
	function fakeWindow(height: number) {
		const win = new EventTarget() as unknown as Window & { navigator: { standalone: boolean } };
		const state = { height, safeTop: 59 };
		const probe = { style: { cssText: "" }, remove: () => undefined };
		Object.defineProperties(win, {
			getComputedStyle: { value: () => ({ getPropertyValue: () => `${state.safeTop}px` }) },
			innerWidth: { get: () => 430 },
			innerHeight: { get: () => state.height },
			screen: { value: { width: 430, height: 932 } },
			navigator: { value: { standalone: true } },
			visualViewport: { value: undefined },
			document: { value: Object.assign(new EventTarget(), { body: { appendChild: () => undefined }, createElement: () => probe, documentElement: { get clientHeight() { return state.height; } } }) },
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

	it("does not set the height for a window that starts below the clock (inset 0), and reads the inset again on every check", () => {
		vi.useFakeTimers();
		const root = document.createElement("html");
		const { win, state } = fakeWindow(873);
		state.safeTop = 0;
		const stop = watchAppHeight(root, win as never);
		expect(root.style.getPropertyValue("--pwa-vh")).toBe("");

		// The inset settles late: the page turns out to be drawn behind the clock after all.
		state.safeTop = 59;
		vi.advanceTimersByTime(200);
		expect(root.style.getPropertyValue("--pwa-vh")).toBe("932px");

		// And a turn takes it away again.
		state.safeTop = 0;
		win.dispatchEvent(new Event("orientationchange"));
		expect(root.style.getPropertyValue("--pwa-vh")).toBe("");
		stop();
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
	it("cannot scroll the page itself in the installed app, while lists inside screens still scroll", () => {
		const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "pwa.css"), "utf8");
		expect(/html\[data-installed\] \{([^}]*)\}/.exec(css)?.[1]).toMatch(/overflow:\s*hidden/);
		const body = /html\[data-installed\] body \{([^}]*)\}/.exec(css)?.[1] ?? "";
		expect(body).toMatch(/position:\s*fixed/);
		expect(body).toMatch(/overflow:\s*hidden/);
		// The scrolling lists keep their own overflow.
		expect(/\.pwa-sc \{([^}]*)\}/.exec(css)?.[1]).toMatch(/overflow-y:\s*auto/);
		expect(/\.pwa-chat-log \{([^}]*)\}/.exec(css)?.[1] ?? "").toMatch(/overflow-y:\s*(auto|scroll)/);
	});

	const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "pwa.css"), "utf8");

	it("takes the corrected height in every full-height screen: app, overlays, sheets and sign-in", () => {
		// No full-height rule uses 100dvh by itself: each reads --pwa-vh (or the keyboard's own height) first.
		const bare = [...css.matchAll(/[^\n]*\b\d+dvh[^\n]*/g)].map((match) => match[0]!.trim()).filter((line) => !/var\(--pwa-(vh|vv-height), 100dvh\)/.test(line));
		expect(bare).toEqual([]);
		for (const selector of [".pwa-app"]) {
			const block = new RegExp(`${selector.replace(".", "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
			expect(block, selector).toMatch(/height:\s*var\(--pwa-vh/);
		}
		expect(/html,\s*body,\s*#root \{([^}]*)\}/.exec(css)?.[1]).toMatch(/height:\s*var\(--pwa-vh, 100%\)/);
		// With the keyboard up, pages and sheets take the visible height, not the full one.
		expect(/html\[data-kb\] \.pwa-pg \{([^}]*)\}/.exec(css)?.[1]).toMatch(/height:\s*var\(--pwa-vv-height/);
	});
});

describe("watchPageScroll", () => {
	/** A window whose page can be scrolled; the real document is used so a field can have the focus. */
	function scrollable(standalone: boolean) {
		const win = new EventTarget() as unknown as Window & { scrollX: number; scrollY: number; scrollTo: (x: number, y: number) => void };
		const state = { y: 0 };
		const scrollTo = vi.fn((_x: number, y: number) => {
			state.y = y;
		});
		Object.defineProperties(win, {
			scrollX: { get: () => 0 },
			scrollY: { get: () => state.y },
			scrollTo: { value: scrollTo },
			navigator: { value: { standalone } },
			document: { value: document },
			setTimeout: { value: (run: () => void, ms: number) => window.setTimeout(run, ms) },
			clearTimeout: { value: (id: number) => window.clearTimeout(id) },
		});
		return { win, state, scrollTo };
	}

	afterEach(() => document.body.replaceChildren());

	it("puts a page that was scrolled by a status bar back to 0 after the focus leaves", () => {
		vi.useFakeTimers();
		const root = document.createElement("html");
		const { win, state } = scrollable(true);
		const stop = watchPageScroll(root, win as never);
		const field = document.createElement("textarea");
		document.body.append(field);
		field.focus();

		// iOS scrolled the page to keep the field in view: it is left alone while the keyboard is up.
		state.y = 59;
		win.dispatchEvent(new Event("scroll"));
		expect(state.y).toBe(59);

		field.blur();
		win.dispatchEvent(new Event("focusout"));
		expect(state.y).toBe(0);
		stop();
	});

	it("puts it back on a tab change and on return from the background", () => {
		vi.useFakeTimers();
		const root = document.createElement("html");
		const { win, state } = scrollable(true);
		const stop = watchPageScroll(root, win as never);

		// The scroll event never came (iOS scrolled without one): a tap on the tab bar sets it right.
		state.y = 59;
		win.dispatchEvent(new Event("click"));
		expect(state.y).toBe(0);

		state.y = 59;
		document.dispatchEvent(new Event("visibilitychange"));
		expect(state.y).toBe(0);

		state.y = 59;
		win.dispatchEvent(new Event("pageshow"));
		expect(state.y).toBe(0);
		stop();
	});

	it("looks again late, after the keyboard has closed", () => {
		vi.useFakeTimers();
		const root = document.createElement("html");
		const { win, state } = scrollable(true);
		const stop = watchPageScroll(root, win as never);
		const field = document.createElement("textarea");
		document.body.append(field);
		field.focus();
		win.dispatchEvent(new Event("focusin"));
		state.y = 59;
		// The focus goes without any event reaching the page; the late check finds the page still scrolled.
		field.blur();
		vi.advanceTimersByTime(2_000);
		win.dispatchEvent(new Event("resize"));
		vi.advanceTimersByTime(2_000);
		expect(state.y).toBe(0);
		stop();
	});

	it("marks the installed app for the stylesheet, and does nothing in a Safari tab", () => {
		const root = document.createElement("html");
		const app = scrollable(true);
		const stopApp = watchPageScroll(root, app.win as never);
		expect(root.hasAttribute("data-installed")).toBe(true);
		stopApp();
		expect(root.hasAttribute("data-installed")).toBe(false);

		const tab = scrollable(false);
		tab.state.y = 59;
		const stopTab = watchPageScroll(root, tab.win as never);
		tab.win.dispatchEvent(new Event("scroll"));
		expect(root.hasAttribute("data-installed")).toBe(false);
		expect(tab.state.y).toBe(59);
		stopTab();
	});

	it("leaves a page that is already at the top alone", () => {
		const root = document.createElement("html");
		const { win, scrollTo } = scrollable(true);
		const stop = watchPageScroll(root, win as never);
		win.dispatchEvent(new Event("scroll"));
		expect(scrollTo).not.toHaveBeenCalled();
		stop();
	});
});
