// A control must show it was touched the moment the finger lands. The CSS :active
// state does not do that on a phone: engines wait a moment (to tell a tap from the
// start of a scroll) before they set it. So the press is set here, on the pointer
// going down, and taken off when it goes up or is taken over by a scroll
// (`pointercancel`). The look of it lives in pwa.css under `[data-pressed]`.

const PRESSABLE = "button:not(:disabled), a[href], summary, label";

/** The control a touch on `target` presses, if any. */
export function pressableAt(target: EventTarget | null): Element | null {
	return target instanceof Element ? target.closest(PRESSABLE) : null;
}

/** Starts listening on the document. Returns the stop function. */
export function installPress(doc: Document = document): () => void {
	let pressed: Element | null = null;
	const release = () => {
		pressed?.removeAttribute("data-pressed");
		pressed = null;
	};
	const down = (event: PointerEvent) => {
		release();
		pressed = pressableAt(event.target);
		pressed?.setAttribute("data-pressed", "");
	};
	doc.addEventListener("pointerdown", down, { capture: true, passive: true });
	doc.addEventListener("pointerup", release, { capture: true, passive: true });
	doc.addEventListener("pointercancel", release, { capture: true, passive: true });
	return () => {
		release();
		doc.removeEventListener("pointerdown", down, { capture: true });
		doc.removeEventListener("pointerup", release, { capture: true });
		doc.removeEventListener("pointercancel", release, { capture: true });
	};
}
