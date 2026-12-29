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
	return height > 0 ? pt(height) : "niet ondersteund";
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

/**
 * Where the app ends against the window it is in. The tab bar and every bottom button hang on this edge, so a photo
 * of it says at once whether the page is too tall for its window (and by how much).
 */
export function appBottom(win: Env): string {
	const app = win.document.getElementById("pwa-app") ?? win.document.querySelector(".pwa-app");
	if (!app) return "n/a";
	const bottom = app.getBoundingClientRect().bottom;
	const over = Math.round((bottom - win.innerHeight) * 10) / 10;
	const verdict = over > 1 ? `${over} pt onder het venster` : "past in het venster";
	return `${pt(bottom)}, venster ${pt(win.innerHeight)}: ${verdict}`;
}

/** "26.1" from an iPhone's user agent, or "onbekend". Only the version is read, never the whole string. */
export function iosVersion(userAgent: string): string {
	const match = /OS (\d+)[_.](\d+)(?:[_.](\d+))?/.exec(userAgent);
	return match ? [match[1], match[2], match[3]].filter((part) => part !== undefined).join(".") : "onbekend";
}

export function collectScreenDetails(win: Env = window as Env): Detail[] {
	const viewport = win.visualViewport;
	const root = win.document.documentElement;
	const installed = win.navigator.standalone === true || win.matchMedia?.("(display-mode: standalone)").matches === true;
	return [
		{ label: "Geopend als", value: installed ? "app op het beginscherm" : "tabblad in de browser" },
		{ label: "iOS-versie", value: iosVersion(win.navigator.userAgent) },
		{ label: "Hoogte van de pagina", value: pt(win.innerHeight) },
		{ label: "Breedte van de pagina", value: pt(win.innerWidth) },
		{ label: "Hoogte van het zichtbare deel", value: pt(viewport?.height) },
		{ label: "Bovenkant van het zichtbare deel", value: pt(viewport?.offsetTop) },
		{ label: "Zoom van het zichtbare deel", value: viewport?.scale === undefined ? "n/a" : String(viewport.scale) },
		{ label: "100vh", value: lengthOf(win.document, "100vh") },
		{ label: "100dvh", value: lengthOf(win.document, "100dvh") },
		{ label: "100lvh", value: lengthOf(win.document, "100lvh") },
		{ label: "100svh", value: lengthOf(win.document, "100svh") },
		{ label: "Hoogte van het scherm", value: pt(win.screen.height) },
		{ label: "Breedte van het scherm", value: pt(win.screen.width) },
		{ label: "Veilig gebied boven", value: insetOf(win, "top") },
		{ label: "Veilig gebied onder", value: insetOf(win, "bottom") },
		{ label: "Veilig gebied links", value: insetOf(win, "left") },
		{ label: "Veilig gebied rechts", value: insetOf(win, "right") },
		{ label: "Toetsenbord", value: root.hasAttribute("data-kb") ? "aan" : "uit" },
		{ label: "Hoogtecorrectie", value: root.style.getPropertyValue("--pwa-vh") || "geen" },
		{ label: "Onderkant van de app", value: appBottom(win) },
	];
}
