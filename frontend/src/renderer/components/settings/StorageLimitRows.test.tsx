import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { settings, update } = vi.hoisted(() => ({ settings: vi.fn(), update: vi.fn() }));
vi.mock("../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: settings(), isLoading: false }),
	useUpdateStorageLimits: () => ({ update, saving: false, error: undefined }),
}));

import { StorageLimitRows } from "./StorageLimitRows";

const defaults = { goCacheLimitGb: 10, goCacheAutoClean: false, minFreeDiskGb: 15 };

describe("StorageLimitRows", () => {
	beforeEach(() => {
		settings.mockReturnValue({ storageLimits: defaults });
		update.mockReset();
	});

	it("shows the defaults with automatic clearing off", () => {
		render(<StorageLimitRows />);
		expect(screen.getByRole("switch", { name: "Clear the Go cache over the limit" })).not.toBeChecked();
		expect(screen.getByRole("button", { name: "Go build cache limit" })).toHaveTextContent("10 GB");
		expect(screen.getByRole("button", { name: "Free space for new worktrees" })).toHaveTextContent("15 GB");
	});

	it("says what AO removes by itself and what it keeps", () => {
		render(<StorageLimitRows />);
		expect(screen.getByText(/daemon\.log\.before-rotation/)).toHaveTextContent("temp folder");
	});

	it("saves all three limits when one changes", async () => {
		render(<StorageLimitRows />);
		await userEvent.click(screen.getByRole("switch", { name: "Clear the Go cache over the limit" }));
		expect(update).toHaveBeenCalledWith({ ...defaults, goCacheAutoClean: true });
	});

	it("cannot switch clearing on without a limit", () => {
		settings.mockReturnValue({ storageLimits: { ...defaults, goCacheLimitGb: 0 } });
		render(<StorageLimitRows />);
		expect(screen.getByRole("switch", { name: "Clear the Go cache over the limit" })).toBeDisabled();
	});

	it("is hidden on a daemon without the limits", () => {
		settings.mockReturnValue({});
		const { container } = render(<StorageLimitRows />);
		expect(container).toBeEmptyDOMElement();
	});
});
