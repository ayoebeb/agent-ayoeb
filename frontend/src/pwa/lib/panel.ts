import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useDialogFocus } from "./dialog-focus";
import { dragIntent, sheetOffset, shouldDismiss, VelocityTracker, type DragIntent } from "./gesture";
import { Motion, place, prefersReducedMotion, runFade, runSpring, SPRING_FLICK, SPRING_SHEET, SPRING_SMOOTH, type SpringConfig, type Target } from "./motion";

/**
 * How a full-screen view or a sheet arrives and leaves:
 *  - push  a chat or a file, in from the right and back out to the right
 *  - rise  a full-screen view that comes up from the bottom (new task, a file opened from a chat)
 *  - sheet a card over a dimmed screen, up from the bottom
 *  - fade  a picture, growing a little out of nothing
 */
export type PanelKind = "push" | "rise" | "sheet" | "fade";

/** The page underneath moves this far (as a share of the width) while a page slides over it, like iOS. */
const PARALLAX = 0.28;
/** The scrim behind a pushed page is this dark while the page covers the one underneath. */
const PUSH_DIM = 0.38;
/** A swipe that starts this close to the left edge belongs to iOS's own back gesture. */
export const EDGE_PX = 20;

/** The top of a sheet takes a pull down even when its content could scroll: the grab handle and the title around it. */
const HANDLE_ZONE = 44;

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

function targetsFor(kind: PanelKind, panel: HTMLElement, scrim: HTMLElement | null, size: number, under: HTMLElement | null = null): Target[] {
	switch (kind) {
		case "push": {
			const targets: Target[] = [{ el: panel, frame: (value) => ({ transform: `translate3d(${value}px, 0, 0)` }) }];
			if (scrim) targets.push({ el: scrim, frame: (value) => ({ opacity: String(PUSH_DIM * clamp01(1 - value / size)) }) });
			if (under) targets.push({ el: under, frame: (value) => ({ transform: `translate3d(${-(1 - clamp01(value / size)) * size * PARALLAX}px, 0, 0)` }) });
			return targets;
		}
		case "rise":
			return [{ el: panel, frame: (value) => ({ transform: `translate3d(0, ${value}px, 0)` }) }];
		case "sheet": {
			const targets: Target[] = [{ el: panel, frame: (value) => ({ transform: `translate3d(0, ${value}px, 0)` }) }];
			if (scrim) targets.push({ el: scrim, frame: (value) => ({ opacity: String(clamp01(1 - value / size)) }) });
			return targets;
		}
		case "fade":
			return [{ el: panel, frame: (value) => ({ opacity: String(clamp01(1 - value)), transform: `scale(${1 - 0.06 * clamp01(value)})` }) }];
	}
}

/** How far the view travels to be out of sight: a screen width, its own height, or a whole step for a fade. */
function travel(kind: PanelKind, panel: HTMLElement): number {
	if (kind === "push") return window.innerWidth || panel.offsetWidth || 1;
	if (kind === "fade") return 1;
	return panel.offsetHeight || window.innerHeight || 1;
}

function clearStyles(...elements: (HTMLElement | null)[]) {
	for (const el of elements) {
		if (!el) continue;
		el.style.transform = "";
		el.style.opacity = "";
		el.style.willChange = "";
		el.style.pointerEvents = "";
	}
}

/** The scroll position of whatever scrolls under the finger, from the touched element up to the panel. */
function scrollTopUnder(target: Element, panel: HTMLElement): number {
	for (let el: Element | null = target; el; el = el.parentElement) {
		const overflow = getComputedStyle(el).overflowY;
		if ((overflow === "auto" || overflow === "scroll") && el.scrollHeight > el.clientHeight + 1) return el.scrollTop;
		if (el === panel) break;
	}
	return 0;
}

/** Of er onder de vinger iets zijwaarts scrolt dat nog naar links terug kan (een tabel, een rij chips): dan is de veeg voor dat ding. */
function scrolledSideways(target: Element, panel: HTMLElement): boolean {
	for (let el: Element | null = target; el; el = el.parentElement) {
		const overflow = getComputedStyle(el).overflowX;
		if ((overflow === "auto" || overflow === "scroll") && el.scrollWidth > el.clientWidth + 1 && el.scrollLeft > 0) return true;
		if (el === panel) break;
	}
	return false;
}

export type PanelHandle = {
	/** The moving element. */
	panelRef: React.RefObject<HTMLElement | null>;
	/** The dimmed background of a sheet; it fades with the sheet. */
	scrimRef: React.RefObject<HTMLElement | null>;
	/** Where a pull down is accepted when it is not the whole panel (a full-screen view takes it on its top bar). */
	grabRef: React.RefObject<HTMLElement | null>;
	/** Leaves with the animation, then calls `onClose`. Safe to call twice. */
	close: () => void;
	/** For the history: the phone's own back gesture already animated (`instant`), or something animated nothing. */
	closeFromHistory: (instant: boolean) => void;
};

/**
 * Arrival, leaving, and the drag-down of a sheet. Everything it moves can be
 * grabbed and reversed at any moment, and starts from where it is on the screen.
 */
export function usePanel({ kind, onClose, under }: { kind: PanelKind; onClose: () => void; under?: () => HTMLElement | null }): PanelHandle {
	const panelRef = useRef<HTMLElement>(null);
	const scrimRef = useRef<HTMLElement>(null);
	const grabRef = useRef<HTMLElement>(null);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	const underRef = useRef(under);
	underRef.current = under;

	const live = useRef({ motion: undefined as Motion | undefined, fade: undefined as { stop: () => void } | undefined, size: 1, leaving: false, committed: false, closed: false });

	const targets = useCallback((): Target[] => {
		const panel = panelRef.current;
		return panel ? targetsFor(kind, panel, scrimRef.current, live.current.size, underRef.current?.() ?? null) : [];
	}, [kind]);

	const finishClose = useCallback(() => {
		if (live.current.closed) return;
		live.current.closed = true;
		onCloseRef.current();
	}, []);

	const rest = useCallback(() => {
		live.current.motion = undefined;
		clearStyles(panelRef.current, scrimRef.current, underRef.current?.() ?? null);
	}, []);

	useLayoutEffect(() => {
		const panel = panelRef.current;
		if (!panel) return;
		const state = live.current;
		state.size = travel(kind, panel);
		state.leaving = false;
		state.closed = false;
		state.committed = false;
		const moving = targets();
		if (prefersReducedMotion()) {
			// Less motion: the view fades in place instead of travelling.
			const fades = [panel, ...(scrimRef.current ? [scrimRef.current] : [])];
			const stops = fades.map((el) => runFade(el, 0, 1, 160, () => clearStyles(el)));
			return () => {
				stops.forEach((stop) => stop.stop());
				clearStyles(panel, scrimRef.current, underRef.current?.() ?? null);
			};
		}
		place(moving, state.size);
		state.motion = runSpring(moving, state.size, 0, 0, kind === "sheet" || kind === "rise" ? SPRING_SHEET : SPRING_SMOOTH, rest);
		return () => {
			state.motion?.stop();
			state.motion = undefined;
			state.fade?.stop();
			clearStyles(panel, scrimRef.current, underRef.current?.() ?? null);
		};
	}, [kind, rest, targets]);

	const leave = useCallback(
		(committed: boolean) => {
			const state = live.current;
			const panel = panelRef.current;
			if (state.leaving || state.closed) return;
			if (!panel) return finishClose();
			state.leaving = true;
			state.committed = committed;
			if (kind === "push" || kind === "rise" || committed) panel.style.pointerEvents = "none";
			if (prefersReducedMotion()) {
				state.fade = runFade(panel, 1, 0, 120, finishClose);
				if (scrimRef.current) runFade(scrimRef.current, 1, 0, 120, () => undefined);
				return;
			}
			// From where it is on the screen, at the speed it has: a view that was still arriving turns around smoothly.
			const from = state.motion?.stop() ?? { value: 0, velocity: 0 };
			state.motion = runSpring(targets(), from.value, state.size, from.velocity, SPRING_SHEET, finishClose);
		},
		[finishClose, kind, targets],
	);

	const close = useCallback(() => leave(false), [leave]);
	const closeFromHistory = useCallback(
		(instant: boolean) => {
			if (!instant) return leave(true);
			live.current.motion?.stop();
			finishClose();
		},
		[finishClose, leave],
	);

	// The pull down: sheets and full-screen views that rise.
	useEffect(() => {
		if (kind !== "sheet" && kind !== "rise") return;
		const panel = panelRef.current;
		const surface = grabRef.current ?? panel;
		if (!panel || !surface) return;
		const state = live.current;
		const tracker = new VelocityTracker();
		let start: { x: number; y: number; scrollTop: number; fromHandle: boolean } | undefined;
		let intent: DragIntent = "ignore";
		let base = 0;
		let from = 0;
		let offset = 0;

		const onStart = (event: TouchEvent) => {
			const touch = event.touches[0];
			const target = event.target instanceof Element ? event.target : undefined;
			start = undefined;
			if (!touch || event.touches.length !== 1 || !target || state.committed || state.closed) return;
			// Writing in a field belongs to the field: its text selection and its own scrolling.
			if (target.closest("input, textarea, select")) return;
			start = { x: touch.clientX, y: touch.clientY, scrollTop: scrollTopUnder(target, panel), fromHandle: surface !== panel || Boolean(target.closest("[data-grab]")) || touch.clientY - panel.getBoundingClientRect().top < HANDLE_ZONE };
			intent = "undecided";
			tracker.reset();
			tracker.push(event.timeStamp, touch.clientY);
		};

		const onMove = (event: TouchEvent) => {
			const touch = event.touches[0];
			if (!start || !touch) return;
			if (intent === "undecided") {
				intent = dragIntent({ dx: touch.clientX - start.x, dy: touch.clientY - start.y, scrollTop: start.scrollTop, fromHandle: start.fromHandle });
				if (intent === "drag") {
					// Take over from whatever is playing, right where it is, so the sheet stays under the finger.
					const held = state.motion?.stop() ?? { value: 0, velocity: 0 };
					state.motion = undefined;
					state.leaving = false;
					panel.style.willChange = "transform";
					base = held.value;
					from = touch.clientY;
					offset = base;
				}
			}
			if (intent !== "drag") return;
			if (event.cancelable) event.preventDefault();
			tracker.push(event.timeStamp, touch.clientY);
			offset = sheetOffset(base + (touch.clientY - from), state.size);
			place(targets(), offset);
		};

		const onEnd = (event: TouchEvent) => {
			if (intent !== "drag") {
				start = undefined;
				return;
			}
			intent = "ignore";
			start = undefined;
			const velocity = event.type === "touchcancel" ? 0 : tracker.velocity(event.timeStamp);
			if (shouldDismiss({ offset, velocity, size: state.size })) {
				state.leaving = true;
				state.motion = runSpring(targets(), offset, state.size, velocity, SPRING_SHEET, finishClose);
			} else {
				// Back where it was; a flick that fell short bounces a little, a slow let-go just settles.
				const config: SpringConfig = Math.abs(velocity) > 300 ? SPRING_FLICK : SPRING_SHEET;
				state.motion = runSpring(targets(), offset, 0, velocity, config, rest);
			}
		};

		surface.addEventListener("touchstart", onStart, { passive: true });
		surface.addEventListener("touchmove", onMove, { passive: false });
		surface.addEventListener("touchend", onEnd);
		surface.addEventListener("touchcancel", onEnd);
		return () => {
			surface.removeEventListener("touchstart", onStart);
			surface.removeEventListener("touchmove", onMove);
			surface.removeEventListener("touchend", onEnd);
			surface.removeEventListener("touchcancel", onEnd);
		};
	}, [finishClose, kind, rest, targets]);

	// Terugvegen: een pagina die van rechts kwam, veeg je overal vanaf terug (behalve de rand: die is van iOS).
	useEffect(() => {
		if (kind !== "push") return;
		const panel = panelRef.current;
		if (!panel) return;
		const state = live.current;
		const tracker = new VelocityTracker();
		let start: { x: number; y: number } | undefined;
		let dragging = false;
		let ignored = false;
		let base = 0;
		let from = 0;
		let offset = 0;

		const onStart = (event: TouchEvent) => {
			const touch = event.touches[0];
			const target = event.target instanceof Element ? event.target : undefined;
			start = undefined;
			dragging = false;
			ignored = false;
			if (!touch || event.touches.length !== 1 || !target || state.committed || state.closed) return;
			// Tekst schrijven, een ingezoomde foto en iOS's eigen randgebaar horen niet bij ons.
			if (touch.clientX < EDGE_PX || target.closest("input, textarea, select, [data-no-swipe]") || scrolledSideways(target, panel)) return;
			start = { x: touch.clientX, y: touch.clientY };
			tracker.reset();
			tracker.push(event.timeStamp, touch.clientX);
		};

		const onMove = (event: TouchEvent) => {
			const touch = event.touches[0];
			if (!start || !touch || ignored) return;
			const dx = touch.clientX - start.x;
			const dy = touch.clientY - start.y;
			if (!dragging) {
				if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
					// Verticaal scrollen: dat is van de pagina.
					ignored = true;
					return;
				}
				if (dx < 8 || dx < Math.abs(dy) * 1.3) return;
				dragging = true;
				const held = state.motion?.stop() ?? { value: 0, velocity: 0 };
				state.motion = undefined;
				state.leaving = false;
				window.getSelection?.()?.removeAllRanges();
				panel.style.willChange = "transform";
				base = held.value;
				from = touch.clientX;
				offset = base;
			}
			if (event.cancelable) event.preventDefault();
			tracker.push(event.timeStamp, touch.clientX);
			offset = Math.max(0, base + (touch.clientX - from));
			place(targets(), offset);
		};

		const onEnd = (event: TouchEvent) => {
			if (!dragging) {
				start = undefined;
				return;
			}
			dragging = false;
			start = undefined;
			const velocity = event.type === "touchcancel" ? 0 : tracker.velocity(event.timeStamp);
			if (shouldDismiss({ offset, velocity, size: state.size })) {
				state.leaving = true;
				state.committed = true;
				panel.style.pointerEvents = "none";
				state.motion = runSpring(targets(), offset, state.size, velocity, SPRING_SHEET, finishClose);
			} else {
				const config: SpringConfig = Math.abs(velocity) > 300 ? SPRING_FLICK : SPRING_SHEET;
				state.motion = runSpring(targets(), offset, 0, velocity, config, rest);
			}
		};

		panel.addEventListener("touchstart", onStart, { passive: true });
		panel.addEventListener("touchmove", onMove, { passive: false });
		panel.addEventListener("touchend", onEnd);
		panel.addEventListener("touchcancel", onEnd);
		return () => {
			panel.removeEventListener("touchstart", onStart);
			panel.removeEventListener("touchmove", onMove);
			panel.removeEventListener("touchend", onEnd);
			panel.removeEventListener("touchcancel", onEnd);
		};
	}, [finishClose, kind, rest, targets]);

	useDialogFocus(panelRef, close);

	return { panelRef, scrimRef, grabRef, close, closeFromHistory };
}
