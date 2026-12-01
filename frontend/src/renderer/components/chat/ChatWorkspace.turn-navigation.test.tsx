import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatFixtureLongHistory } from "../../lib/chat-fixture";
import { renderChat as render } from "../../test/render-chat";
import { useUiStore, type ChatTurnFocus } from "../../stores/ui-store";
import type { ConversationSnapshot } from "../../types/conversation";
import { ChatWorkspace } from "./ChatWorkspace";
import { TURN_MAX_OLDER_PAGES } from "./turn-navigation";

// A Stand card opens the chat at the turn that wrote it: the turn's answer is
// brought into view and marked, from older pages when needed.

vi.mock("../NotificationCenter", () => ({ NotificationCenter: () => <button type="button" aria-label="Notifications" /> }));

let restoreGeometry: (() => void) | undefined;

/** Browser geometry for the virtualized timeline: 600px rows in an 800px view. */
function stubGeometry() {
	const bounds = HTMLElement.prototype.getBoundingClientRect;
	const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!.get!;
	const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!.get!;
	const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!.get!;
	const spies = [
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const log = this.closest<HTMLElement>('[role="log"]');
			if (this.hasAttribute("data-index")) {
				const offset = this.style.transform
					? Number(this.style.transform.match(/translateY\(([-\d.]+)px\)/)?.[1] ?? 0)
					: Number(this.dataset.index) * 618;
				return { ...bounds.call(this), top: 20 + offset - (log?.scrollTop ?? 0), height: 600, width: 768 } as DOMRect;
			}
			// A message already sits where the scroll lands it.
			if (this.hasAttribute("data-chat-message-id")) return { ...bounds.call(this), top: 96, height: 100, width: 700 } as DOMRect;
			if (this.classList.contains("relative") && this.style.height) {
				return { ...bounds.call(this), top: 20 - (log?.scrollTop ?? 0), height: Number.parseFloat(this.style.height), width: 768 } as DOMRect;
			}
			return bounds.call(this);
		}),
		vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
			return this.getAttribute("role") === "log" ? 800 : clientHeight.call(this);
		}),
		vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
			if (this.getAttribute("role") !== "log") return scrollHeight.call(this);
			return 20 + Array.from(this.querySelectorAll<HTMLElement>('[style*="height"]'))
				.reduce((sum, node) => sum + (Number.parseFloat(node.style.height) || 0), 0);
		}),
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
			return this.hasAttribute("data-index") ? 600 : Number.parseFloat(this.style.height) || offsetHeight.call(this);
		}),
	];
	restoreGeometry = () => spies.forEach((spy) => spy.mockRestore());
}

const MISSING = "That explanation was not found. This is the chat from around that time.";
const toasts = () => useUiStore.getState().globalToasts.map((toast) => toast.title);
const marked = () => Array.from(document.querySelectorAll<HTMLElement>("[data-anchor-flash]"))
	.map((element) => element.dataset.chatMessageId ?? element.dataset.chatTurn);

/** The newest turns only, with earlier ones a page away. */
function newestOnly(snapshot: ConversationSnapshot, firstTurn: number): ConversationSnapshot {
	const older = new Set(snapshot.turns.slice(0, firstTurn).map((turn) => turn.id));
	return {
		...snapshot,
		hasMoreBefore: true,
		turns: snapshot.turns.slice(firstTurn),
		items: snapshot.items.filter((item) => !older.has(item.turnId!)),
	};
}

/** When a card written during that turn would be stamped. */
const during = (snapshot: ConversationSnapshot, turn: number) =>
	new Date(Date.parse(snapshot.turns.find((entry) => entry.id === `turn-h${turn}`)!.requestedAt) + 20_000).toISOString();

const request = (turn: ChatTurnFocus) => ({ id: "card-1", text: "", turn });

/** The virtual window follows scrolling, which jsdom does not report by itself. */
const waitForChat = (check: () => void) => waitFor(() => {
	fireEvent.scroll(screen.getByRole("log"));
	check();
}, { timeout: 4_000 });

describe("opening the turn a Stand card was written in", () => {
	beforeEach(() => {
		stubGeometry();
		useUiStore.setState({ globalToasts: [], globalToast: null });
	});
	afterEach(() => {
		restoreGeometry?.();
		restoreGeometry = undefined;
	});

	it("scrolls to that turn's answer and marks it, with the work left folded", async () => {
		const snapshot = chatFixtureLongHistory(100);
		const handled = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} annotationNavigationRequest={request({ turnId: "turn-h5", at: during(snapshot, 5) })} onAnnotationNavigationHandled={handled} />);

		await waitForChat(() => expect(marked()).toContain("hr-5"));
		expect(handled).toHaveBeenCalledWith("card-1");
		// Only the answer is marked, and "Worked for" stays closed.
		expect(marked()).toEqual(["hr-5"]);
		const row = document.querySelector('[data-chat-turn^="turn-h5"]')!;
		expect(row.querySelector('[data-turn-worked] [aria-expanded="true"]')).toBeNull();
		expect(toasts()).toEqual([]);
		// The mark lasts a couple of seconds.
		await waitFor(() => expect(marked()).toEqual([]), { timeout: 4_000 });
	});

	it("loads older pages until the turn is there", async () => {
		const full = chatFixtureLongHistory(100);
		const onLoadOlder = vi.fn();
		const turn = request({ turnId: "turn-h5", at: during(full, 5) });
		const view = render(<ChatWorkspace snapshot={newestOnly(full, 40)} hasOlder onLoadOlder={onLoadOlder} annotationNavigationRequest={turn} />);
		await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));

		view.rerender(<ChatWorkspace snapshot={newestOnly(full, 20)} hasOlder onLoadOlder={onLoadOlder} />);
		await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(2));
		view.rerender(<ChatWorkspace snapshot={full} onLoadOlder={onLoadOlder} />);

		await waitForChat(() => expect(marked()).toEqual(["hr-5"]));
		expect(onLoadOlder).toHaveBeenCalledTimes(2);
		expect(toasts()).toEqual([]);
	});

	it(`asks for at most ${TURN_MAX_OLDER_PAGES} older pages, then says so`, async () => {
		const full = chatFixtureLongHistory(60);
		let first = 58;
		let view: ReturnType<typeof render>;
		// Every page brings two older turns, none of them the one asked for.
		const onLoadOlder = vi.fn(() => {
			first -= 2;
			queueMicrotask(() => view.rerender(<ChatWorkspace snapshot={newestOnly(full, first)} hasOlder onLoadOlder={onLoadOlder} />));
		});
		view = render(<ChatWorkspace snapshot={newestOnly(full, first)} hasOlder onLoadOlder={onLoadOlder} annotationNavigationRequest={request({ turnId: "turn-gone", at: during(full, 0) })} />);

		await waitForChat(() => expect(toasts()).toEqual([MISSING]));
		expect(onLoadOlder).toHaveBeenCalledTimes(TURN_MAX_OLDER_PAGES);
	});

	it("goes to the closest place by time, and says so, when the turn is gone", async () => {
		const snapshot = chatFixtureLongHistory(100);
		const onLoadOlder = vi.fn();
		render(<ChatWorkspace snapshot={snapshot} hasOlder onLoadOlder={onLoadOlder} annotationNavigationRequest={request({ turnId: "turn-gone", at: during(snapshot, 5) })} />);

		await waitForChat(() => expect(marked()).toEqual(["hr-5"]));
		expect(toasts()).toEqual([MISSING]);
		// The time is inside the loaded history, so older pages cannot hold it.
		expect(onLoadOlder).not.toHaveBeenCalled();
	});

	it("does the same for a card with no turn recorded", async () => {
		const snapshot = chatFixtureLongHistory(100);
		render(<ChatWorkspace snapshot={snapshot} annotationNavigationRequest={request({ at: during(snapshot, 7) })} />);

		await waitForChat(() => expect(marked()).toEqual(["hr-7"]));
		expect(toasts()).toEqual([MISSING]);
	});
});
