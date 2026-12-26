// The installed app on an iPhone can start with a page that is drawn from the very
// top of the screen but is told it is as tall as the screen minus the status bar
// (innerHeight, 100dvh and 100% all say so). Everything pinned to that height then
// ends one status bar above the bottom: the tab bar floats, with empty space below.
// This measures the page, and where it is that much short sets `--pwa-vh` on <html>
// to the real height. Where the height is right it sets nothing, so the CSS keeps
// its own 100dvh and nothing moves.
//
// A page one status bar taller than its window could scroll by that much, and iOS
// also scrolls the page itself when a field gets focus. A page left scrolled puts
// the tab bar a status bar too high and cuts off the header, so in the installed
// app the page never scrolls (the stylesheet) and goes back to 0 if it does (watchPageScroll).

import { textFieldFocused } from "./keyboard";

/** The most a status bar (with the Dynamic Island) is tall, in points. A bigger gap is a keyboard or a window, not this. */
export const STATUS_BAR_MAX_PX = 80;
/** A smaller gap is rounding, not a status bar. */
export const STATUS_BAR_MIN_PX = 20;

export type Measure = {
	innerWidth: number;
	innerHeight: number;
	/** document.documentElement.clientHeight */
	clientHeight?: number;
	/** visualViewport.height and .scale, when there is one */
	visualHeight?: number;
	visualScale?: number;
	screenWidth: number;
	screenHeight: number;
	/** navigator.standalone: only iOS has it, and it is true for the installed app. */
	standalone: boolean;
};

/**
 * The height the page should be, or undefined when the height it already has is
 * right. Only the installed iOS app is corrected: in a Safari tab 100dvh already
 * is the visible height, and a keyboard (a gap far above a status bar) never counts.
 */
export function correctedHeight(measure: Measure): number | undefined {
	if (!measure.standalone) return undefined;
	const seen = Math.max(measure.innerHeight, measure.clientHeight ?? 0, (measure.visualHeight ?? 0) * (measure.visualScale || 1));
	// iOS reports the screen in portrait whichever way the phone is held.
	const long = Math.max(measure.screenWidth, measure.screenHeight);
	const short = Math.min(measure.screenWidth, measure.screenHeight);
	const screen = measure.innerWidth > measure.innerHeight ? short : long;
	const gap = screen - seen;
	return gap >= STATUS_BAR_MIN_PX && gap <= STATUS_BAR_MAX_PX ? screen : undefined;
}

/** Late checks: the numbers iOS reports can still be settling just after a launch, a turn or a return. */
const LATE_CHECKS_MS = [150, 500, 1500];

type Env = Window & { navigator: Navigator & { standalone?: boolean } };

function measure(win: Env): Measure {
	const viewport = win.visualViewport;
	return {
		innerWidth: win.innerWidth,
		innerHeight: win.innerHeight,
		clientHeight: win.document.documentElement.clientHeight,
		visualHeight: viewport?.height,
		visualScale: viewport?.scale,
		screenWidth: win.screen.width,
		screenHeight: win.screen.height,
		standalone: win.navigator.standalone === true,
	};
}

/** Keeps `--pwa-vh` right at launch, after a turn, and on return from the background. Returns the stop function. */
export function watchAppHeight(root: HTMLElement = document.documentElement, win: Env = window as Env): () => void {
	let late: number[] = [];
	const update = () => {
		const height = correctedHeight(measure(win));
		if (height === undefined) root.style.removeProperty("--pwa-vh");
		else root.style.setProperty("--pwa-vh", `${Math.round(height)}px`);
	};
	const recheck = () => {
		update();
		for (const id of late) win.clearTimeout(id);
		late = LATE_CHECKS_MS.map((delay) => win.setTimeout(update, delay));
	};
	const events: [EventTarget, string][] = [
		[win, "resize"],
		[win, "orientationchange"],
		[win, "pageshow"],
		[win, "focus"],
		[win.document, "visibilitychange"],
	];
	if (win.visualViewport) events.push([win.visualViewport, "resize"]);
	for (const [target, name] of events) target.addEventListener(name, recheck);
	recheck();
	return () => {
		for (const [target, name] of events) target.removeEventListener(name, recheck);
		for (const id of late) win.clearTimeout(id);
		root.style.removeProperty("--pwa-vh");
	};
}

type ScrollEnv = Env & { scrollX: number; scrollY: number; scrollTo: (x: number, y: number) => void };

/**
 * In the installed app: marks <html data-installed> (the stylesheet then pins the
 * page so it cannot scroll) and puts a page that did get scrolled back to 0. While
 * a text field has focus the keyboard is up and iOS scrolls the page to keep the
 * field in view, so it is left alone then; it is put back when the focus goes, on a
 * tab change, and on return from the background. Lists inside screens scroll on
 * their own and are not touched. Returns the stop function.
 */
export function watchPageScroll(root: HTMLElement = document.documentElement, win: ScrollEnv = window as ScrollEnv): () => void {
	if (win.navigator.standalone !== true) return () => undefined;
	root.setAttribute("data-installed", "");
	let late: number[] = [];
	const reset = () => {
		if (textFieldFocused(win.document)) return;
		if (win.scrollX !== 0 || win.scrollY !== 0) win.scrollTo(0, 0);
	};
	const recheck = () => {
		reset();
		for (const id of late) win.clearTimeout(id);
		late = LATE_CHECKS_MS.map((delay) => win.setTimeout(reset, delay));
	};
	const events: [EventTarget, string, boolean?][] = [
		[win, "scroll"],
		[win, "focusout"],
		[win, "resize"],
		[win, "orientationchange"],
		[win, "pageshow"],
		[win, "focus"],
		[win.document, "visibilitychange"],
		// A tap on the tab bar (or anything else) is the moment a left-over scroll would otherwise stay.
		[win, "click", true],
	];
	for (const [target, name, capture] of events) target.addEventListener(name, recheck, capture);
	recheck();
	return () => {
		for (const [target, name, capture] of events) target.removeEventListener(name, recheck, capture);
		for (const id of late) win.clearTimeout(id);
		root.removeAttribute("data-installed");
	};
}
