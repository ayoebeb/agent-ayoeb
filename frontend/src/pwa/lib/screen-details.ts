// The numbers that decide how tall the page is on this phone, for one screenshot
// from the Connection sheet. They hold nothing about the PC: no address, no name.

export type Detail = { label: string; value: string };

type Env = Window & { navigator: Navigator & { standalone?: boolean } };

const pt = (value: number | undefined) => (value === undefined || Number.isNaN(value) ? "n/a" : `${Math.round(value * 10) / 10} pt`);

/** The height of a probe element given a CSS length: how 100vh, 100dvh, 100lvh and 100svh come out right now. */
function lengthOf(doc: Document, css: string): string {
	const probe = doc.createElement("div");
	probe.style.cssText = `position:fixed;top:0;left:0;width:0;visibility:hidden;pointer-events:none;height:${css}`;
	doc.body.appendChild(probe);
	const height = probe.offsetHeight;
	probe.remove();
	// An engine that does not know the unit leaves the height at 0.
	return height > 0 ? pt(height) : "not supported";
}

/** A safe-area inset as the engine resolves it. */
function insetOf(win: Env, side: "top" | "right" | "bottom" | "left"): string {
	const probe = win.document.createElement("div");
	probe.style.cssText = `position:fixed;visibility:hidden;pointer-events:none;padding-${side}:env(safe-area-inset-${side}, 0px)`;
	win.document.body.appendChild(probe);
	const value = win.getComputedStyle(probe).getPropertyValue(`padding-${side}`);
	probe.remove();
	return value ? `${parseFloat(value) || 0} pt` : "n/a";
}

/** "26.1" from an iPhone's user agent, or "unknown". Only the version is read, never the whole string. */
export function iosVersion(userAgent: string): string {
	const match = /OS (\d+)[_.](\d+)(?:[_.](\d+))?/.exec(userAgent);
	return match ? [match[1], match[2], match[3]].filter((part) => part !== undefined).join(".") : "unknown";
}

export function collectScreenDetails(win: Env = window as Env): Detail[] {
	const viewport = win.visualViewport;
	const root = win.document.documentElement;
	const installed = win.navigator.standalone === true || win.matchMedia?.("(display-mode: standalone)").matches === true;
	return [
		{ label: "Opened as", value: installed ? "installed app" : "browser tab" },
		{ label: "iOS version", value: iosVersion(win.navigator.userAgent) },
		{ label: "Inner height", value: pt(win.innerHeight) },
		{ label: "Inner width", value: pt(win.innerWidth) },
		{ label: "Visual viewport height", value: pt(viewport?.height) },
		{ label: "Visual viewport top", value: pt(viewport?.offsetTop) },
		{ label: "Visual viewport scale", value: viewport?.scale === undefined ? "n/a" : String(viewport.scale) },
		{ label: "100vh", value: lengthOf(win.document, "100vh") },
		{ label: "100dvh", value: lengthOf(win.document, "100dvh") },
		{ label: "100lvh", value: lengthOf(win.document, "100lvh") },
		{ label: "100svh", value: lengthOf(win.document, "100svh") },
		{ label: "Screen height", value: pt(win.screen.height) },
		{ label: "Screen width", value: pt(win.screen.width) },
		{ label: "Safe area top", value: insetOf(win, "top") },
		{ label: "Safe area bottom", value: insetOf(win, "bottom") },
		{ label: "Safe area left", value: insetOf(win, "left") },
		{ label: "Safe area right", value: insetOf(win, "right") },
		{ label: "Keyboard flag", value: root.hasAttribute("data-kb") ? "on" : "off" },
		{ label: "Height correction", value: root.style.getPropertyValue("--pwa-vh") || "none" },
	];
}
