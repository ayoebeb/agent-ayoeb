import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { systemDrawsBack, useBackToClose } from "./back";

afterEach(async () => {
	cleanup();
	// Closing a view takes its history entry back, which finishes a moment later.
	await new Promise((resolve) => setTimeout(resolve, 80));
});

const pop = () =>
	act(async () => {
		window.history.back();
		await new Promise((resolve) => setTimeout(resolve, 80));
	});

describe("useBackToClose with views on top of each other", () => {
	it("closes only the top view with the back gesture", async () => {
		const first = vi.fn();
		const second = vi.fn();
		renderHook(() => useBackToClose(true, first));
		renderHook(() => useBackToClose(true, second));

		await pop();
		expect(second).toHaveBeenCalledOnce();
		expect(first).not.toHaveBeenCalled();
	});

	it("does not close the view below when the top one closes by its own button", async () => {
		const first = vi.fn();
		const second = vi.fn();
		renderHook(() => useBackToClose(true, first));
		const top = renderHook(() => useBackToClose(true, second));

		top.unmount();
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 80));
		});
		expect(first).not.toHaveBeenCalled();

		await pop();
		expect(first).toHaveBeenCalledOnce();
	});
});

describe("one animation for one back swipe", () => {
	const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

	it("knows which phones draw the back gesture themselves", () => {
		expect(systemDrawsBack({ userAgent: IPHONE, maxTouchPoints: 5 })).toBe(true);
		// an iPad that says it is a Mac
		expect(systemDrawsBack({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 5 })).toBe(true);
		expect(systemDrawsBack({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 0 })).toBe(false);
		expect(systemDrawsBack({ userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/126 Mobile", maxTouchPoints: 5 })).toBe(false);
	});

	it("tells the view to close at once when the phone drew the swipe, and to animate when nothing was drawn", async () => {
		const close = vi.fn();
		renderHook(() => useBackToClose(true, close));
		await pop();
		expect(close).toHaveBeenLastCalledWith(false);

		const agent = vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(IPHONE);
		try {
			const again = vi.fn();
			renderHook(() => useBackToClose(true, again));
			await pop();
			expect(again).toHaveBeenLastCalledWith(true);
		} finally {
			agent.mockRestore();
		}
	});

	it("closes nothing, and animates nothing, when a view closes itself and the history catches up", async () => {
		const close = vi.fn();
		const view = renderHook(() => useBackToClose(true, close));
		view.unmount();
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 80));
		});
		expect(close).not.toHaveBeenCalled();
	});
});
