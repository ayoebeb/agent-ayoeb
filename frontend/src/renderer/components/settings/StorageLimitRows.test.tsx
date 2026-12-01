import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { settings, update } = vi.hoisted(() => ({ settings: vi.fn(), update: vi.fn() }));
vi.mock("../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: settings(), isLoading: false }),
	useUpdateStorageLimits: () => ({ update, saving: false, error: undefined }),
}));

import { StorageLimitRows } from "./StorageLimitRows";

const defaults = { goCacheLimitGb: 10, minFreeDiskGb: 15 };

describe("StorageLimitRows", () => {
	beforeEach(() => {
		settings.mockReturnValue({ storageLimits: defaults });
		update.mockReset();
	});

	it("shows the two limits", () => {
		render(<StorageLimitRows />);
		expect(screen.getByRole("button", { name: "Go build cache limit" })).toHaveTextContent("10 GB");
		expect(screen.getByRole("button", { name: "Free space for new worktrees" })).toHaveTextContent("15 GB");
	});

	it("has no switch that removes or clears anything", () => {
		render(<StorageLimitRows />);
		expect(screen.queryAllByRole("switch")).toHaveLength(0);
	});

	it("says AO removes nothing by itself", () => {
		render(<StorageLimitRows />);
		expect(screen.getByText(/Nothing\. The list below shows what a later cleanup would remove/)).toBeInTheDocument();
	});

	it("is hidden on a daemon without the limits", () => {
		settings.mockReturnValue({});
		const { container } = render(<StorageLimitRows />);
		expect(container).toBeEmptyDOMElement();
	});
});
