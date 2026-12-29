import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserDownloadProjectSettings } from "../../../shared/browser-downloads";
import { aoBridge } from "../../lib/bridge";
import { ProjectBrowserDownloadsSettings } from "./ProjectBrowserDownloadsSettings";

const base: BrowserDownloadProjectSettings = {
	projectId: "p1",
	folder: null,
	defaultFolder: "C:\\Users\\me\\Downloads\\Ayo\\Demo",
	effectiveFolder: "C:\\Users\\me\\Downloads\\Ayo\\Demo",
	askFirst: false,
};

describe("ProjectBrowserDownloadsSettings", () => {
	let getSettings: ReturnType<typeof vi.fn>;
	let setSettings: ReturnType<typeof vi.fn>;
	let chooseDirectory: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		getSettings = vi.fn(async () => base);
		setSettings = vi.fn(async (input: { folder?: string | null; askFirst?: boolean }) => ({
			...base,
			folder: input.folder === undefined ? base.folder : input.folder,
			effectiveFolder: input.folder ?? base.effectiveFolder,
			askFirst: input.askFirst ?? base.askFirst,
		}));
		chooseDirectory = vi.fn(async () => "D:\\Reports");
		vi.spyOn(aoBridge.browser.downloads, "getProjectSettings").mockImplementation(getSettings as never);
		vi.spyOn(aoBridge.browser.downloads, "setProjectSettings").mockImplementation(setSettings as never);
		vi.spyOn(aoBridge.app, "chooseDirectory").mockImplementation(chooseDirectory as never);
	});
	afterEach(() => vi.restoreAllMocks());

	it("shows where files go and lets the user choose another folder, then go back", async () => {
		render(<ProjectBrowserDownloadsSettings projectId="p1" projectName="Demo" />);
		expect(await screen.findByText(/Currently: C:\\Users\\me\\Downloads\\Ayo\\Demo/u)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Use default" })).not.toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Choose folder" }));
		await waitFor(() => expect(setSettings).toHaveBeenCalledWith({ projectId: "p1", projectName: "Demo", folder: "D:\\Reports" }));
		expect(await screen.findByText(/Currently: D:\\Reports/u)).toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Use default" }));
		await waitFor(() => expect(setSettings).toHaveBeenLastCalledWith({ projectId: "p1", projectName: "Demo", folder: null }));
	});

	it("switches back to asking first", async () => {
		render(<ProjectBrowserDownloadsSettings projectId="p1" projectName="Demo" />);
		await userEvent.click(await screen.findByRole("switch", { name: "Ask before saving a download" }));
		await waitFor(() => expect(setSettings).toHaveBeenCalledWith({ projectId: "p1", projectName: "Demo", askFirst: true }));
		expect(await screen.findByText(/Asking first/u)).toBeInTheDocument();
	});

	it("says why a folder was refused", async () => {
		setSettings.mockRejectedValueOnce(new Error("Error invoking remote method 'browser:downloads:projectSettings:set': Error: Ayo cannot write to that folder. Choose another one."));
		render(<ProjectBrowserDownloadsSettings projectId="p1" projectName="Demo" />);
		await userEvent.click(await screen.findByRole("button", { name: "Choose folder" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Ayo cannot write to that folder. Choose another one.");
	});

	it("does not change anything when the folder picker is cancelled", async () => {
		chooseDirectory.mockResolvedValueOnce(null);
		render(<ProjectBrowserDownloadsSettings projectId="p1" projectName="Demo" />);
		await userEvent.click(await screen.findByRole("button", { name: "Choose folder" }));
		expect(setSettings).not.toHaveBeenCalled();
	});
});
