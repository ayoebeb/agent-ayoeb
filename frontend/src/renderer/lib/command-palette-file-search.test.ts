import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMAND_PALETTE_FILE_SEARCH_LIMIT, commandPaletteFileSearchQueryOptions } from "./command-palette-file-search";

const { localGet, remoteGet } = vi.hoisted(() => ({ localGet: vi.fn(), remoteGet: vi.fn() }));

vi.mock("./host-clients", () => ({
	clientForSessionHost: (hostId?: string) => ({ GET: hostId ? remoteGet : localGet }),
}));

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

describe("command palette file search", () => {
	it("uses the bounded local or connected-host workspace search", async () => {
		localGet.mockResolvedValue({ data: { results: [{ path: "src/App.tsx", status: "modified", binary: false }], truncated: false } });
		remoteGet.mockResolvedValue({ data: { results: [{ path: "README.md", status: "unmodified", binary: false }], truncated: false } });
		const local = commandPaletteFileSearchQueryOptions({
			target: { projectId: "p", sessionId: "s" }, query: "App", errorMessage: "failed",
		});
		const remote = commandPaletteFileSearchQueryOptions({
			target: { projectId: "p", sessionId: "s", hostId: "host-a" }, query: "read", errorMessage: "failed",
		});

		expect(local.queryKey).toEqual(["session-workspace-search", "s", "App", COMMAND_PALETTE_FILE_SEARCH_LIMIT]);
		expect(remote.queryKey).toEqual(["session-workspace-search", "host-a", "s", "read", COMMAND_PALETTE_FILE_SEARCH_LIMIT]);
		expect((await local.queryFn()).results[0]?.path).toBe("src/App.tsx");
		expect((await remote.queryFn()).results[0]?.path).toBe("README.md");
		expect(localGet).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/workspace/search",
			expect.objectContaining({ params: { path: { sessionId: "s" }, query: { query: "App", limit: 20 } } }),
		);
		expect(remoteGet).toHaveBeenCalledTimes(1);
	});

});
