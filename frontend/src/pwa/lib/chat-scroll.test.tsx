import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { distanceFromBottom, fitHeight, isNearBottom, NEAR_BOTTOM_PX, scrollAfterPrepend, useChatScroll } from "./chat-scroll";

afterEach(cleanup);

describe("where the reader is", () => {
	it("measures the distance from the bottom, and calls the last stretch the bottom", () => {
		expect(distanceFromBottom({ scrollHeight: 2000, scrollTop: 1200, clientHeight: 700 })).toBe(100);
		expect(distanceFromBottom({ scrollHeight: 500, scrollTop: 0, clientHeight: 700 })).toBe(0);
		expect(isNearBottom({ scrollHeight: 2000, scrollTop: 1300, clientHeight: 700 })).toBe(true);
		expect(isNearBottom({ scrollHeight: 2000, scrollTop: 1300 - NEAR_BOTTOM_PX - 5, clientHeight: 700 })).toBe(false);
	});

	it("keeps a reader's place when older messages are added above", () => {
		expect(scrollAfterPrepend(300, 2000, 2450)).toBe(750);
		expect(scrollAfterPrepend(300, 2000, 2000)).toBe(300);
		expect(scrollAfterPrepend(300, 2000, 1900)).toBe(300);
	});
});

/** A scroller whose size the test decides: jsdom does no layout. */
function Chat({ changeKey, prependKey, onApi }: { changeKey: string; prependKey: number; onApi: (api: ReturnType<typeof useChatScroll>) => void }) {
	const scroll = useChatScroll({ changeKey, prependKey });
	onApi(scroll);
	return (
		<div data-testid="scroller" ref={scroll.scrollerRef}>
			<div ref={scroll.contentRef} />
		</div>
	);
}

function mount() {
	let height = 3000;
	let api!: ReturnType<typeof useChatScroll>;
	const view = render(<Chat changeKey="a" onApi={(next) => (api = next)} prependKey={0} />);
	const scroller = view.getByTestId("scroller");
	let top = 0;
	Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => height });
	Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 700 });
	Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (value: number) => (top = value) });
	const rerender = (changeKey: string, prependKey = 0) => view.rerender(<Chat changeKey={changeKey} onApi={(next) => (api = next)} prependKey={prependKey} />);
	return { scroller, rerender, api: () => api, grow: (by: number) => (height += by), top: () => top, setTop: (value: number) => (top = value) };
}

describe("useChatScroll", () => {
	it("follows new messages while the reader is at the bottom", () => {
		const chat = mount();
		chat.rerender("b"); // the first change brings it to the bottom
		expect(chat.top()).toBe(3000);
		chat.grow(400);
		chat.rerender("c");
		expect(chat.top()).toBe(3400);
	});

	it("leaves a reader who scrolled up where they are", () => {
		const chat = mount();
		chat.rerender("b");
		chat.setTop(1200);
		act(() => void chat.scroller.dispatchEvent(new Event("scroll")));
		chat.grow(400);
		chat.rerender("c");
		expect(chat.top()).toBe(1200);
	});

	it("takes the reader to the bottom again when they send something", () => {
		const chat = mount();
		chat.rerender("b");
		chat.setTop(500);
		act(() => void chat.scroller.dispatchEvent(new Event("scroll")));
		chat.grow(100);
		act(() => chat.api().stick());
		expect(chat.top()).toBe(3100);
		chat.grow(100);
		chat.rerender("c");
		expect(chat.top()).toBe(3200);
	});

	it("keeps the place of a reader higher up when older messages appear above", () => {
		const chat = mount();
		chat.rerender("b");
		chat.setTop(900);
		act(() => void chat.scroller.dispatchEvent(new Event("scroll")));
		chat.grow(600); // older messages drawn above
		chat.rerender("b", 1);
		expect(chat.top()).toBe(1500);
	});

	it("stays at the bottom when older messages appear and the reader is there", () => {
		const chat = mount();
		chat.rerender("b");
		chat.grow(600);
		chat.rerender("b", 1);
		expect(chat.top()).toBe(3600);
	});
});

describe("useChatScroll while history is drawn in the background", () => {
	let observe: (() => void) | undefined;
	beforeEach(() => {
		vi.stubGlobal("ResizeObserver", class {
			constructor(run: () => void) {
				observe = run;
			}
			observe() {}
			disconnect() {}
		});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		observe = undefined;
	});

	it("stays exactly at the bottom when a late scroll event sees growth above and near the end", () => {
		const chat = mount();
		chat.rerender("b"); // at the bottom
		expect(chat.top()).toBe(3000);
		chat.grow(29000); // older messages drawn above, in one go
		chat.rerender("b", 1);
		expect(chat.top()).toBe(32000);
		chat.grow(122); // formatted text / a table / a picture near the end gets its height later
		// the scroll event of our own scrolling arrives after that growth, before we followed it
		act(() => void chat.scroller.dispatchEvent(new Event("scroll")));
		act(() => observe?.());
		expect(chat.top()).toBe(32122);
		// and the chat is still following
		chat.grow(300);
		act(() => observe?.());
		expect(chat.top()).toBe(32422);
	});

	it("does not move under the finger of a reader who scrolled up while history is drawn", () => {
		const chat = mount();
		chat.rerender("b");
		chat.setTop(1000);
		act(() => void chat.scroller.dispatchEvent(new Event("scroll")));
		chat.grow(29000);
		chat.rerender("b", 1); // above: the place is kept
		expect(chat.top()).toBe(30000);
		chat.grow(122); // near the end
		act(() => void chat.scroller.dispatchEvent(new Event("scroll")));
		act(() => observe?.());
		expect(chat.top()).toBe(30000);
	});

	it("follows again when the reader scrolls back to the bottom", () => {
		const chat = mount();
		chat.rerender("b");
		chat.setTop(1000);
		act(() => void chat.scroller.dispatchEvent(new Event("scroll")));
		chat.setTop(2290); // within reach of the end (3000 - 700)
		act(() => void chat.scroller.dispatchEvent(new Event("scroll")));
		chat.grow(200);
		act(() => observe?.());
		expect(chat.top()).toBe(3200);
	});
});

describe("fitHeight", () => {
	it("grows a box with its text, up to a limit", () => {
		const box = document.createElement("textarea");
		document.body.append(box);
		Object.defineProperty(box, "scrollHeight", { configurable: true, value: 90 });
		fitHeight(box, 140);
		expect(box.style.height).toBe("90px");
		Object.defineProperty(box, "scrollHeight", { configurable: true, value: 400 });
		fitHeight(box, 140);
		expect(box.style.height).toBe("140px");
		box.remove();
	});
});

describe("useChatScroll when a picture finishes loading", () => {
	it("stays at the bottom when a picture grows the chat, and leaves a reader who scrolled up alone", () => {
		const chat = mount();
		chat.rerender("b"); // at the bottom
		const image = document.createElement("img");
		chat.scroller.firstElementChild!.appendChild(image);
		chat.grow(420); // the picture got its height
		act(() => void image.dispatchEvent(new Event("load")));
		expect(chat.top()).toBe(3420);

		chat.setTop(500); // the reader scrolled up
		chat.grow(400);
		act(() => void chat.scroller.dispatchEvent(new Event("scroll")));
		act(() => void image.dispatchEvent(new Event("load")));
		expect(chat.top()).toBe(500);
	});
});
