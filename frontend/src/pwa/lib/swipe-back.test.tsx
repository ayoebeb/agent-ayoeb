import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePanel } from "./panel";

afterEach(cleanup);

function Page({ onClose }: { onClose: () => void }) {
	const handle = usePanel({ kind: "push", onClose });
	return (
		<div data-testid="page" ref={handle.panelRef as React.RefObject<HTMLDivElement>}>
			<div data-testid="text">tekst</div>
			<input data-testid="field" />
			<div data-no-swipe data-testid="zoomed">ingezoomde foto</div>
			<div data-testid="row" style={{ overflowX: "auto", width: 100 }}>
				lijst
			</div>
		</div>
	);
}

function touch(target: Element, type: "touchstart" | "touchmove" | "touchend", x: number, y: number, time: number) {
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: y }] });
	Object.defineProperty(event, "timeStamp", { value: time });
	act(() => void target.dispatchEvent(event));
	return event;
}

/** Een veeg met een vaste snelheid: de test mag niet afhangen van hoe snel hij zelf loopt. */
function swipe(target: Element, fromX: number, toX: number, y = 300, stepMs = 12) {
	touch(target, "touchstart", fromX, y, 0);
	let last!: Event;
	const steps = 8;
	for (let i = 1; i <= steps; i++) last = touch(target, "touchmove", fromX + ((toX - fromX) * i) / steps, y, i * stepMs);
	touch(target, "touchend", toX, y, steps * stepMs + 5);
	return last;
}

describe("terug vegen vanaf overal in de pagina", () => {
	it("sluit de pagina met een veeg naar rechts, ook midden op het scherm", () => {
		const onClose = vi.fn();
		const view = render(<Page onClose={onClose} />);
		const last = swipe(view.getByTestId("text"), 150, 380);
		expect(last.defaultPrevented).toBe(true);
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("laat een korte, langzame veeg de pagina niet sluiten, die springt terug", () => {
		const onClose = vi.fn();
		const view = render(<Page onClose={onClose} />);
		const page = view.getByTestId("page");
		touch(page, "touchstart", 150, 300, 0);
		for (let i = 1; i <= 8; i++) touch(page, "touchmove", 150 + i * 6, 300, i * 100);
		touch(page, "touchend", 198, 300, 1500);
		expect(onClose).not.toHaveBeenCalled();
	});

	it("laat het randgebaar van iOS met rust: een veeg vanaf de rand doet niets", () => {
		const onClose = vi.fn();
		const view = render(<Page onClose={onClose} />);
		const last = swipe(view.getByTestId("text"), 8, 300);
		expect(last.defaultPrevented).toBe(false);
		expect(onClose).not.toHaveBeenCalled();
	});

	it("laat verticaal scrollen met rust", () => {
		const onClose = vi.fn();
		const view = render(<Page onClose={onClose} />);
		const page = view.getByTestId("text");
		touch(page, "touchstart", 150, 300, 0);
		const move = touch(page, "touchmove", 160, 380, 20);
		touch(page, "touchmove", 330, 400, 40);
		touch(page, "touchend", 330, 400, 60);
		expect(move.defaultPrevented).toBe(false);
		expect(onClose).not.toHaveBeenCalled();
	});

	it("laat tekst schrijven, een ingezoomde foto en een zijwaartse lijst met rust", () => {
		const onClose = vi.fn();
		const view = render(<Page onClose={onClose} />);
		swipe(view.getByTestId("field"), 150, 380);
		swipe(view.getByTestId("zoomed"), 150, 380);
		const row = view.getByTestId("row");
		Object.defineProperty(row, "scrollWidth", { value: 400 });
		Object.defineProperty(row, "clientWidth", { value: 100 });
		Object.defineProperty(row, "scrollLeft", { value: 50, writable: true });
		swipe(row, 150, 380);
		expect(onClose).not.toHaveBeenCalled();
	});
});
