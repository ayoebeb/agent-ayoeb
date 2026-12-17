import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { StandItem } from "../lib/stand";
import { useStandExplanation } from "./useStandExplanation";

const loadOlder = vi.hoisted(() => vi.fn());
const snapshot = vi.hoisted(() => ({ turns: [], items: [] }));
vi.mock("./useConversation", () => ({
	useConversation: () => ({ snapshot, isLoading: false, isLoadingOlder: false, hasOlder: true, loadOlder }),
}));

afterEach(() => {
	vi.useRealTimers();
});

it("asks again when a request for older history is swallowed, and gives up after a few", () => {
	vi.useFakeTimers();
	const item = { hostId: "box", sessionId: "o", sourceTurnId: "t1", updatedAt: "2026-12-17T11:00:00Z" } as unknown as StandItem;
	const { result } = renderHook(() => useStandExplanation(item));
	expect(loadOlder).toHaveBeenCalledTimes(1);
	expect(result.current.status).toBe("loading");

	act(() => void vi.advanceTimersByTime(2_000));
	expect(loadOlder).toHaveBeenCalledTimes(2);

	for (let attempt = 0; attempt < 5; attempt += 1) act(() => void vi.advanceTimersByTime(2_000));
	expect(loadOlder).toHaveBeenCalledTimes(4);
	expect(result.current.status).toBe("missing");
});
