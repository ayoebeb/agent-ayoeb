import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePendingRequest } from "./useCrew";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../lib/host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/host-clients")>()),
	clientForSessionHost: () => ({ GET: get }),
}));
vi.mock("./useConversation", () => ({ toSnapshot: (wire: unknown) => wire }));

const approval = { kind: "activity", activityKind: "approval", status: "pending", requestId: "r1", sequence: 1 };
const later = Array.from({ length: 41 }, (_, index) => ({ kind: "activity", activityKind: "command", status: "completed", sequence: index + 2 }));
const all = [approval, ...later];

/** The daemon serves only the newest `limit` entries. */
const serve = (_path: string, options: { params: { query: { limit: number } } }) => {
	const { limit } = options.params.query;
	return Promise.resolve({ data: { turns: [], items: all.slice(-limit), hasMoreBefore: all.length > limit } });
};

function read(waiting: boolean) {
	const client = new QueryClient();
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	return renderHook(() => usePendingRequest("w-1", undefined, true, waiting), { wrapper });
}

describe("usePendingRequest", () => {
	beforeEach(() => {
		get.mockReset().mockImplementation(serve);
	});

	it("finds a waiting worker's request behind more than 40 newer entries", async () => {
		const { result } = read(true);
		await waitFor(() => expect(result.current?.approval?.requestId).toBe("r1"));
		expect(get.mock.calls.map(([, options]) => options.params.query.limit)).toEqual([40, 500]);
	});

	it("keeps to the small page for a worker that does not wait", async () => {
		const { result } = read(false);
		await waitFor(() => expect(result.current).toBeDefined());
		expect(result.current?.approval).toBeUndefined();
		expect(get).toHaveBeenCalledTimes(1);
	});
});
