import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { useHostServesMediaVersions } from "./useArtifactVersions";

const { hostGetMock } = vi.hoisted(() => ({ hostGetMock: vi.fn() }));
vi.mock("../lib/host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/host-clients")>()),
	clientForSessionHost: () => ({ GET: hostGetMock }),
}));

describe("useHostServesMediaVersions", () => {
	function renderSupport(enabled = true) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		return renderHook(() => useHostServesMediaVersions({ enabled, hostId: "remote-1", path: "chart.png", sessionId: "s1" }), { wrapper });
	}

	it("is true once the host's list says so", async () => {
		hostGetMock.mockResolvedValue({ data: { mediaVersions: true, path: "chart.png", versions: [] } });
		const { result } = renderSupport();
		await waitFor(() => expect(result.current).toBe(true));
	});

	it("stays false for an older daemon, which does not say so", async () => {
		hostGetMock.mockClear();
		hostGetMock.mockResolvedValue({ data: { path: "chart.png", versions: [] } });
		const { result } = renderSupport();
		await waitFor(() => expect(hostGetMock).toHaveBeenCalled());
		await act(async () => undefined);
		expect(result.current).toBe(false);
	});

	it("does not ask when it is not needed", () => {
		hostGetMock.mockClear();
		renderSupport(false);
		expect(hostGetMock).not.toHaveBeenCalled();
	});
});
