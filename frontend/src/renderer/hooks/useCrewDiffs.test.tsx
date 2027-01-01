import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionActivityState, WorkspaceSession } from "../types/workspace";
import { crewDiffPollMs, useCrewDiffs } from "./useCrew";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../lib/host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/host-clients")>()),
	clientForSessionHost: () => ({ GET: get }),
}));

const SECOND = 1_000;
const HOUR = 3_600 * SECOND;

const worker = (id: string, state?: SessionActivityState) =>
	({ id, activity: state ? { state, lastActivityAt: "2027-01-01T00:00:00Z" } : undefined }) as unknown as WorkspaceSession;

/** `active` workers mid-turn, the rest idle: the mix measured on a busy PC was about one in ten working. */
const crew = (total: number, active: number) => Array.from({ length: total }, (_, index) => worker(`w-${index}`, index < active ? "active" : "idle"));

function mount(workers: WorkspaceSession[], poll = true) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	return renderHook(({ rows }) => useCrewDiffs(rows, undefined, true, poll), { wrapper, initialProps: { rows: workers } });
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const manifestReads = () => get.mock.calls.filter(([path]) => String(path).endsWith("/workspace/manifest")).length;

describe("crewDiffPollMs", () => {
	it("keeps the fast clock for a working agent and for one that reports nothing", () => {
		expect(crewDiffPollMs(worker("a", "active"))).toBe(20_000);
		expect(crewDiffPollMs(worker("a", "unknown"))).toBe(20_000);
		expect(crewDiffPollMs(worker("a"))).toBe(20_000);
	});

	it("slows down for a worker that is not mid-turn", () => {
		for (const state of ["idle", "waiting_input", "blocked", "exited"] as const) expect(crewDiffPollMs(worker("a", state))).toBe(120_000);
	});
});

describe("useCrewDiffs", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		get.mockReset().mockResolvedValue({ data: { sessionId: "w", files: [], sections: {}, summary: { files: 0, additions: 0, deletions: 0 } } });
	});
	afterEach(() => vi.useRealTimers());

	it("reads an hour of a 30-worker crew with far fewer requests than a flat 20 s clock", async () => {
		const { unmount } = mount(crew(30, 3));
		await advance(HOUR);
		const reads = manifestReads();
		unmount();
		// Before: every worker every 20 s, 30 * (1 + 180) = 5430 reads.
		const flatClock = 30 * (1 + HOUR / 20_000);
		// After: 3 working workers every 20 s, 27 idle workers every 120 s.
		expect(reads).toBe(30 + 3 * (HOUR / 20_000) + 27 * (HOUR / 120_000));
		expect(reads).toBeLessThan(flatClock / 3);
	});

	it("reads a worker once more when its turn ends", async () => {
		const { rerender, unmount } = mount([worker("w-0", "active")]);
		await advance(5 * SECOND);
		expect(manifestReads()).toBe(1);
		rerender({ rows: [worker("w-0", "idle")] });
		await advance(1 * SECOND);
		expect(manifestReads()).toBe(2);
		// The idle clock starts after that read: nothing more for a while.
		await advance(60 * SECOND);
		expect(manifestReads()).toBe(2);
		unmount();
	});

	it("does not read again for a worker that stays idle or stays working", async () => {
		const { rerender, unmount } = mount([worker("w-0", "idle"), worker("w-1", "active")]);
		await advance(1 * SECOND);
		expect(manifestReads()).toBe(2);
		rerender({ rows: [worker("w-0", "waiting_input"), worker("w-1", "active")] });
		await advance(1 * SECOND);
		expect(manifestReads()).toBe(2);
		unmount();
	});

	it("reads once and never on a clock for a caller that does not poll", async () => {
		const { unmount } = mount(crew(5, 5), false);
		await advance(HOUR);
		expect(manifestReads()).toBe(5);
		unmount();
	});
});
