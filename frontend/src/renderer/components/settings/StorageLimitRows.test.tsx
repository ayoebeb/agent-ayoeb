import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { settings, update } = vi.hoisted(() => ({ settings: vi.fn(), update: vi.fn() }));
vi.mock("../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: settings(), isLoading: false }),
	useUpdateStorageLimits: () => ({ update, saving: false, error: undefined }),
}));

import { StorageLimitRows } from "./StorageLimitRows";

const defaults = { goCacheLimitGb: 10, goCacheAutoClean: false, minFreeDiskGb: 15, sessionTempAutoClean: false, daemonLogRotation: false };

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

	it("starts with both automatic removals off and switches the session temp one on by itself", async () => {
		render(<StorageLimitRows />);
		expect(screen.getByRole("switch", { name: "Clear the Go cache over the limit" })).not.toBeChecked();
		const temp = screen.getByRole("switch", { name: "Remove a session’s temp folder when it ends" });
		expect(temp).not.toBeChecked();
		await userEvent.click(temp);
		expect(update).toHaveBeenCalledWith({ ...defaults, sessionTempAutoClean: true });
	});

	it("starts with daemon.log rotation off and switches it on by itself", async () => {
		render(<StorageLimitRows />);
		const rotation = screen.getByRole("switch", { name: "Rotate daemon.log when it grows too large" });
		expect(rotation).not.toBeChecked();
		await userEvent.click(rotation);
		expect(update).toHaveBeenCalledWith({ ...defaults, daemonLogRotation: true });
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
