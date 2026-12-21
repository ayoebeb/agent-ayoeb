import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	subscribeLocal: vi.fn(),
	unsubscribeLocal: vi.fn(),
}));

vi.mock("../lib/artifact-file-events", () => ({ subscribeArtifactFileChanges: mocks.subscribeLocal }));

import { useArtifactFileChanges } from "./useArtifactFileChanges";

function render(session: Parameters<typeof useArtifactFileChanges>[0], enabled: boolean) {
	const client = new QueryClient();
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const view = renderHook(({ on }) => useArtifactFileChanges(session, on), { initialProps: { on: enabled }, wrapper });
	return { ...view, client };
}

beforeEach(() => {
	mocks.subscribeLocal.mockReset().mockReturnValue(mocks.unsubscribeLocal);
	mocks.unsubscribeLocal.mockReset();
});

describe("useArtifactFileChanges", () => {
	it("follows a local session's files through the daemon only while enabled", () => {
		const { client, rerender, unmount } = render({ id: "sess-1" }, false);
		expect(mocks.subscribeLocal).not.toHaveBeenCalled();

		rerender({ on: true });
		expect(mocks.subscribeLocal).toHaveBeenCalledWith("sess-1", client);

		unmount();
		expect(mocks.unsubscribeLocal).toHaveBeenCalledTimes(1);
	});
});
