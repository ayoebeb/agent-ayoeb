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
const command = (sequence: number) => ({ kind: "activity", activityKind: "command", status: "completed", sequence });

/** The daemon caps a page's activities whatever `limit` says: `limit` counts messages. */
const PAGE_ACTIVITIES = 20;
let entries: { sequence: number }[] = [];

const serve = (_path: string, options: { params: { query: { beforeSequence?: number } } }) => {
	const { beforeSequence = Number.POSITIVE_INFINITY } = options.params.query;
	const below = entries.filter((entry) => entry.sequence < beforeSequence);
	const items = below.slice(-PAGE_ACTIVITIES);
	return Promise.resolve({ data: { turns: [], items, hasMoreBefore: below.length > items.length, oldestSequence: items[0]?.sequence ?? 0 } });
};

/** The request followed by `later` entries of parallel work. */
const buried = (later: number) => [approval, ...Array.from({ length: later }, (_, index) => command(index + 2))];
const cursors = () => get.mock.calls.map(([, options]) => options.params.query.beforeSequence);

function read(waiting: boolean) {
	const client = new QueryClient();
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	return renderHook(() => usePendingRequest("w-1", undefined, true, waiting), { wrapper });
}

describe("usePendingRequest", () => {
	beforeEach(() => {
		entries = buried(55);
		get.mockReset().mockImplementation(serve);
	});

	it("walks back to a waiting worker's request that the page caps cut off", async () => {
		const { result } = read(true);
		await waitFor(() => expect(result.current?.approval?.requestId).toBe("r1"));
		expect(cursors()).toEqual([undefined, 37, 17]);
	});

	it("stops walking back after a bounded number of pages", async () => {
		entries = buried(1000);
		const { result } = read(true);
		await waitFor(() => expect(result.current).toBeDefined());
		expect(result.current?.approval).toBeUndefined();
		expect(get).toHaveBeenCalledTimes(11);
	});

	it("keeps to the newest page for a worker that does not wait", async () => {
		const { result } = read(false);
		await waitFor(() => expect(result.current).toBeDefined());
		expect(result.current?.approval).toBeUndefined();
		expect(get).toHaveBeenCalledTimes(1);
	});
});
