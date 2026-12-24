// The on-screen keyboard on an iPhone does not resize the page: it covers the
// bottom of it, and the visual viewport shrinks (and may scroll). A screen that
// is pinned to the whole page would hide its message box behind the keys.
// While the keyboard is up, `html[data-kb]` is set and the screens take the
// height and the top of the visual viewport, so the box rides on the keyboard.

/** A visual viewport this much shorter than the window is a keyboard, not a toolbar. */
export const KEYBOARD_MIN_PX = 120;

type Viewport = Pick<VisualViewport, "height" | "offsetTop"> & Partial<Pick<VisualViewport, "addEventListener" | "removeEventListener">>;

/** The keyboard's height, or 0 when there is none. */
export function keyboardHeight(viewport: Pick<VisualViewport, "height" | "offsetTop">, windowHeight: number): number {
	const hidden = windowHeight - viewport.height - viewport.offsetTop;
	const shrunk = windowHeight - viewport.height;
	return shrunk > KEYBOARD_MIN_PX ? Math.max(0, Math.round(hidden)) : 0;
}

/** Keeps `html[data-kb]` and the two variables up to date. Returns the stop function. */
export function watchKeyboard(root: HTMLElement = document.documentElement, viewport: Viewport | null | undefined = window.visualViewport): () => void {
	if (!viewport || !viewport.addEventListener || !viewport.removeEventListener) return () => undefined;
	let frame = 0;
	const update = () => {
		frame = 0;
		const open = window.innerHeight - viewport.height > KEYBOARD_MIN_PX;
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
	viewport.addEventListener("resize", schedule);
	viewport.addEventListener("scroll", schedule);
	update();
	return () => {
		viewport.removeEventListener?.("resize", schedule);
		viewport.removeEventListener?.("scroll", schedule);
		if (frame) window.cancelAnimationFrame(frame);
		root.removeAttribute("data-kb");
		root.style.removeProperty("--pwa-vv-top");
		root.style.removeProperty("--pwa-vv-height");
	};
}
