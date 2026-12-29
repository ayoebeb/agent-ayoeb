// The on-screen keyboard on an iPhone does not resize the page: it covers the
// bottom of it, and the visual viewport shrinks (and may scroll). A screen that
// is pinned to the whole page would hide its message box behind the keys.
// While the keyboard is up, `html[data-kb]` is set and the screens take the
// height and the top of the visual viewport, so the box rides on the keyboard.

/** A visual viewport this much shorter than the window is a keyboard, not a toolbar. */
export const KEYBOARD_MIN_PX = 120;

type Size = Pick<VisualViewport, "height" | "offsetTop"> & Partial<Pick<VisualViewport, "scale">>;
type Viewport = Size & Partial<Pick<VisualViewport, "addEventListener" | "removeEventListener">>;

/**
 * Height the visual viewport lost, in window pixels. Pinch-zoom also shrinks
 * `visualViewport.height` (to innerHeight / scale), so it is scaled back first:
 * a zoomed page with no keyboard loses nothing.
 */
function lostHeight(viewport: Size, windowHeight: number): number {
	return windowHeight - viewport.height * (viewport.scale || 1);
}

/** The keyboard's height, or 0 when there is none. */
export function keyboardHeight(viewport: Size, windowHeight: number): number {
	const scale = viewport.scale || 1;
	const hidden = windowHeight - (viewport.height + viewport.offsetTop) * scale;
	return lostHeight(viewport, windowHeight) > KEYBOARD_MIN_PX ? Math.max(0, Math.round(hidden)) : 0;
}

/** Input types that open the on-screen keys (a checkbox or a button does not). */
const NON_TEXT_INPUTS = new Set(["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"]);

/** Whether a field that opens the keyboard has the focus. Without one, a short viewport is not a keyboard. */
export function textFieldFocused(doc: Document): boolean {
	const active = doc.activeElement as HTMLElement | null;
	if (!active) return false;
	if (active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement) return true;
	if (active instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(active.type);
	return active.isContentEditable === true;
}

/** After an event the viewport may still be moving (iOS animates the keys), so it is read again a little later. */
const LATE_CHECKS_MS = [300, 900];

/**
 * Keeps `html[data-kb]` and the two variables up to date. Returns the stop function.
 * iOS does not always send a viewport resize when the keys go away (a swipe down,
 * the app returning from the background, a turned phone), so besides the
 * viewport's own events it looks again on focus changes, orientation, pageshow and
 * visibility, and once more a moment later.
 */
export function watchKeyboard(root: HTMLElement = document.documentElement, viewport: Viewport | null | undefined = window.visualViewport): () => void {
	if (!viewport || !viewport.addEventListener || !viewport.removeEventListener) return () => undefined;
	const doc = root.ownerDocument ?? document;
	let frame = 0;
	let late: number[] = [];
	const update = () => {
		frame = 0;
		const open = textFieldFocused(doc) && lostHeight(viewport, window.innerHeight) > KEYBOARD_MIN_PX;
		if (open) {
			root.setAttribute("data-kb", "");
			root.style.setProperty("--pwa-vv-top", `${Math.round(viewport.offsetTop)}px`);
			root.style.setProperty("--pwa-vv-height", `${Math.round(viewport.height)}px`);
		} else {
			root.removeAttribute("data-kb");
			root.style.removeProperty("--pwa-vv-top");
			root.style.removeProperty("--pwa-vv-height");
		}
	};
	const schedule = () => {
		if (!frame) frame = window.requestAnimationFrame(update);
	};
	const clearLate = () => {
		for (const id of late) window.clearTimeout(id);
		late = [];
	};
	/** Now, and again after the viewport has had time to settle. */
	const recheck = () => {
		schedule();
		clearLate();
		late = LATE_CHECKS_MS.map((delay) => window.setTimeout(schedule, delay));
	};
	viewport.addEventListener("resize", recheck);
	viewport.addEventListener("scroll", schedule);
	window.addEventListener("focusin", recheck);
	window.addEventListener("focusout", recheck);
	window.addEventListener("orientationchange", recheck);
	window.addEventListener("resize", recheck);
	window.addEventListener("pageshow", recheck);
	doc.addEventListener("visibilitychange", recheck);
	update();
	return () => {
		viewport.removeEventListener?.("resize", recheck);
		viewport.removeEventListener?.("scroll", schedule);
		window.removeEventListener("focusin", recheck);
		window.removeEventListener("focusout", recheck);
		window.removeEventListener("orientationchange", recheck);
		window.removeEventListener("resize", recheck);
		window.removeEventListener("pageshow", recheck);
		doc.removeEventListener("visibilitychange", recheck);
		clearLate();
		if (frame) window.cancelAnimationFrame(frame);
		root.removeAttribute("data-kb");
		root.style.removeProperty("--pwa-vv-top");
		root.style.removeProperty("--pwa-vv-height");
	};
}
