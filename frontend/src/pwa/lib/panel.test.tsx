import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { springAt, SPRING_SHEET } from "./motion";
import { Sheet } from "../components/Sheet";
import { usePanel, type PanelHandle, type PanelKind } from "./panel";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const SIZE = 768; // jsdom has no layout: a view then travels the height of the window

function Panel({ kind = "sheet", onClose, onHandle }: { kind?: PanelKind; onClose: () => void; onHandle?: (handle: PanelHandle) => void }) {
	const handle = usePanel({ kind, onClose });
	onHandle?.(handle);
	return (
		<div>
			<div data-testid="dim" ref={handle.scrimRef as React.RefObject<HTMLDivElement>} />
			<div data-testid="panel" ref={handle.panelRef as React.RefObject<HTMLDivElement>} style={{ overflowY: "auto" }}>
				<div data-testid="scroller" style={{ overflowY: "auto" }}>
					<input data-testid="field" />
					content
				</div>
			</div>
		</div>
	);
}

/** One finger event with the timing the test chooses: a gesture's speed must not depend on how fast the test runs. */
function finger(target: Element, type: "touchstart" | "touchmove" | "touchend", y: number, time: number) {
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: 100, clientY: y }] });
	Object.defineProperty(event, "timeStamp", { value: time });
	act(() => void target.dispatchEvent(event));
	return event;
}

function pull(target: Element, from: number, to: number, startAt: number, steps: number, stepMs: number) {
	finger(target, "touchstart", from, startAt);
	let last!: Event;
	for (let i = 1; i <= steps; i++) last = finger(target, "touchmove", from + ((to - from) * i) / steps, startAt + i * stepMs);
	return last;
}

const translateY = (el: HTMLElement) => Number(/translate3d\(0px, (-?[\d.]+)px|translate3d\(0, (-?[\d.]+)px/.exec(el.style.transform)?.slice(1).find(Boolean) ?? NaN);

/** The opacity a view really shows: its own times that of everything it sits in. */
function shownOpacity(el: HTMLElement): number {
	let shown = 1;
	for (let node: HTMLElement | null = el; node; node = node.parentElement) shown *= node.style.opacity === "" ? 1 : Number(node.style.opacity);
	return shown;
}

describe("a sheet pulled down", () => {
	it("stays fully opaque while it is dragged: only the dimming behind it fades", () => {
		const view = render(<Panel onClose={vi.fn()} />);
		const panel = view.getByTestId("panel");
		const dim = view.getByTestId("dim");
		finger(panel, "touchstart", 100, 0);
		for (const [i, y] of [130, 180, 260, 380].entries()) {
			finger(panel, "touchmove", y, (i + 1) * 40);
			expect(shownOpacity(panel)).toBe(1);
		}
		expect(Number(dim.style.opacity)).toBeLessThan(1);
		finger(panel, "touchend", 380, 1000);
		expect(shownOpacity(panel)).toBe(1);
	});

	it("is not inside the layer that fades (the real Sheet)", () => {
		const view = render(<Sheet label="Test" onClose={vi.fn()}>content</Sheet>);
		const panel = view.getByRole("dialog");
		const dim = panel.parentElement?.querySelector(".pwa-sheet-dim");
		expect(dim).not.toBeNull();
		expect(dim?.contains(panel)).toBe(false);
	});

	it("stays when pulled a little and let go slowly", () => {
		const onClose = vi.fn();
		const view = render(<Panel onClose={onClose} />);
		const panel = view.getByTestId("panel");
		pull(panel, 300, 380, 0, 8, 40);
		expect(translateY(panel)).toBeGreaterThan(60); // followed the finger one to one, from where the pull was taken up
		expect(translateY(panel)).toBeLessThanOrEqual(80);
		finger(panel, "touchend", 380, 600);
		expect(onClose).not.toHaveBeenCalled();
		expect(panel.style.transform).toBe(""); // back at rest
	});

	it("closes when it is flicked down, however short the pull", () => {
		const onClose = vi.fn();
		const view = render(<Panel onClose={onClose} />);
		const panel = view.getByTestId("panel");
		pull(panel, 200, 280, 0, 5, 12); // 80 px in 60 ms
		finger(panel, "touchend", 280, 70);
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("closes when dragged past the middle and let go at rest", () => {
		const onClose = vi.fn();
		const view = render(<Panel onClose={onClose} />);
		const panel = view.getByTestId("panel");
		pull(panel, 100, 560, 0, 20, 40);
		finger(panel, "touchend", 560, 1200); // the finger rested before it lifted
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("takes the touch away from the browser only once it is a pull of the sheet", () => {
		const view = render(<Panel onClose={() => undefined} />);
		const panel = view.getByTestId("panel");
		const start = finger(panel, "touchstart", 300, 0);
		const first = finger(panel, "touchmove", 304, 16); // still within the slop
		const later = finger(panel, "touchmove", 330, 32);
		expect(start.defaultPrevented).toBe(false);
		expect(first.defaultPrevented).toBe(false);
		expect(later.defaultPrevented).toBe(true);
	});

	it("leaves the scrolling inside it alone while the content is scrolled", () => {
		const view = render(<Panel onClose={() => undefined} />);
		const panel = view.getByTestId("panel");
		const scroller = view.getByTestId("scroller");
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 2000 });
		Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
		scroller.scrollTop = 240;
		const last = pull(scroller, 300, 420, 0, 6, 16);
		expect(last.defaultPrevented).toBe(false);
		expect(panel.style.transform).toBe("");
		finger(scroller, "touchend", 420, 120);
	});

	it("takes the pull again once the content is back at its top", () => {
		const view = render(<Panel onClose={() => undefined} />);
		const panel = view.getByTestId("panel");
		const scroller = view.getByTestId("scroller");
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 2000 });
		Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
		scroller.scrollTop = 0;
		pull(scroller, 300, 420, 0, 6, 16);
		expect(translateY(panel)).toBeGreaterThan(50);
	});

	it("does not pull the sheet when the finger is writing in a field", () => {
		const view = render(<Panel onClose={() => undefined} />);
		const panel = view.getByTestId("panel");
		const last = pull(view.getByTestId("field"), 300, 420, 0, 6, 16);
		expect(last.defaultPrevented).toBe(false);
		expect(panel.style.transform).toBe("");
	});

	it("resists a pull up, more and more", () => {
		const onClose = vi.fn();
		const view = render(<Panel onClose={onClose} />);
		const panel = view.getByTestId("panel");
		pull(panel, 20, -180, 0, 10, 20); // from the handle, 200 px up
		const moved = translateY(panel);
		expect(moved).toBeLessThan(0);
		expect(Math.abs(moved)).toBeLessThan(120);
		finger(panel, "touchend", -180, 300);
		expect(onClose).not.toHaveBeenCalled();
	});
});

describe("leaving, and arriving", () => {
	it("leaves once however many times it is asked, and the phone's own back gesture leaves at once", () => {
		const onClose = vi.fn();
		let handle!: PanelHandle;
		render(<Panel onClose={onClose} onHandle={(next) => (handle = next)} />);
		act(() => {
			handle.close();
			handle.close();
		});
		expect(onClose).toHaveBeenCalledOnce();

		const second = vi.fn();
		let other!: PanelHandle;
		render(<Panel kind="push" onClose={second} onHandle={(next) => (other = next)} />);
		act(() => other.closeFromHistory(true));
		expect(second).toHaveBeenCalledOnce();
	});
});

/** A stand-in for the Web Animations API with a clock the test turns by hand. */
class FakeAnimation {
	currentTime = 0;
	onfinish: (() => void) | null = null;
	cancelled = false;
	constructor(readonly keyframes: Keyframe[]) {}
	cancel() {
		this.cancelled = true;
	}
}

describe("a sheet grabbed while it is still arriving", () => {
	let animations: FakeAnimation[];
	beforeEach(() => {
		animations = [];
		vi.stubGlobal("Animation", FakeAnimation);
		vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(((keyframes: Keyframe[]) => {
			const animation = new FakeAnimation(keyframes);
			animations.push(animation);
			return animation;
		}) as never);
	});
	afterEach(() => vi.restoreAllMocks());

	it("slides in from below with a spring, on transform and opacity only", () => {
		const view = render(<Panel onClose={() => undefined} />);
		expect(view.getByTestId("panel").style.transform).toContain(`${SIZE}px`);
		expect(animations.length).toBeGreaterThanOrEqual(1);
		for (const animation of animations) for (const keyframe of animation.keyframes) expect(Object.keys(keyframe).every((key) => ["transform", "opacity", "offset"].includes(key))).toBe(true);
	});

	it("is taken over where it is on the screen, and then follows the finger from there", () => {
		const onClose = vi.fn();
		const view = render(<Panel onClose={onClose} />);
		const panel = view.getByTestId("panel");
		for (const animation of animations) animation.currentTime = 100; // 100 ms into arriving
		const live = springAt(0.1, SIZE, 0, SPRING_SHEET).x;
		expect(live).toBeGreaterThan(0);
		expect(live).toBeLessThan(SIZE);

		finger(panel, "touchstart", 20, 0);
		finger(panel, "touchmove", 40, 16); // past the slop, from the handle: it is a pull of the sheet
		expect(translateY(panel)).toBeCloseTo(live, 1); // no jump: it stays exactly where it was
		finger(panel, "touchmove", 100, 32);
		expect(translateY(panel)).toBeCloseTo(live + 60, 1); // 1:1 from there on
		expect(animations.every((animation) => animation.cancelled)).toBe(true);
		expect(onClose).not.toHaveBeenCalled();
	});

	it("turns around when closed half-way through arriving, from where it is", () => {
		const view = render(<Panel onClose={() => undefined} />);
		for (const animation of animations) animation.currentTime = 80;
		const arriving = animations.length;
		let handle!: PanelHandle;
		view.rerender(<Panel onClose={() => undefined} onHandle={(next) => (handle = next)} />);
		act(() => handle.close());
		const leaving = animations.slice(arriving);
		expect(leaving.length).toBeGreaterThan(0);
		const first = String(leaving[0]!.keyframes[0]!.transform);
		const from = Number(/(-?[\d.]+)px/.exec(first)?.[1]);
		expect(from).toBeCloseTo(springAt(0.08, SIZE, 0, SPRING_SHEET).x, 1);
		expect(String(leaving[0]!.keyframes.at(-1)!.transform)).toContain(`${SIZE}px`);
	});
});
