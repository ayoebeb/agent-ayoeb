import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBackToClose } from "./back";

afterEach(async () => {
	cleanup();
	// Closing a view takes its history entry back, which finishes a moment later.
	await new Promise((resolve) => setTimeout(resolve, 30));
});

const pop = () =>
	act(async () => {
		window.history.back();
		await new Promise((resolve) => setTimeout(resolve, 20));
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
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(first).not.toHaveBeenCalled();

		await pop();
		expect(first).toHaveBeenCalledOnce();
	});
});
