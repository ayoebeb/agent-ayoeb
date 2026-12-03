import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { useUiStore } from "../../stores/ui-store";
import { BrowserChromeSection, openChromeAgentsSettings } from "./BrowserChromeSection";

function renderSection() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<BrowserChromeSection />
		</QueryClientProvider>,
	);
}

const base = {
	extensionId: "eefgahhblbmjpccfcnpkhkadgcccnibg",
	extensionPath: "/Users/me/.ao/data/browser-chrome/extension",
	extensionBundled: true,
	hostPath: "/Users/me/.ao/data/browser-chrome/ao-browser-host",
};
const chrome = {
	id: "chrome" as const,
	name: "Google Chrome",
	extensionsPage: "chrome://extensions",
	installed: true,
	registered: false,
	connected: false,
	location: "/m",
};
const brave = { ...chrome, id: "brave" as const, name: "Brave", extensionsPage: "brave://extensions" };
const absentChrome = { ...chrome, installed: false };
const notSetUp = { ...base, enabled: false, connected: false, browsers: [absentChrome, brave] };
const setUp = { ...notSetUp, enabled: true, browsers: [absentChrome, { ...brave, registered: true }] };
const connected = {
	...setUp,
	connected: true,
	clientVersion: "0.1.0",
	browsers: [absentChrome, { ...brave, registered: true, connected: true }],
};

describe("BrowserChromeSection", () => {
	beforeEach(() => useUiStore.setState({ developerMode: true }));
	afterEach(() => {
		vi.restoreAllMocks();
		useUiStore.setState({ developerMode: false });
	});

	it("stays hidden outside Developer mode until Chrome mode is set up", async () => {
		useUiStore.setState({ developerMode: false });
		const get = vi.spyOn(apiClient, "GET").mockResolvedValue({ data: notSetUp } as never);
		const { unmount } = renderSection();
		await waitFor(() => expect(get).toHaveBeenCalled());
		expect(screen.queryByText("Agents in your browser")).not.toBeInTheDocument();
		unmount();

		// Once set up, it stays reachable so the user can remove it.
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: connected } as never);
		renderSection();
		expect(await screen.findByText("Connected · extension 0.1.0")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
	});

	it("opens the Browser settings and scrolls to the section", async () => {
		const open = vi.fn();
		const scrollIntoView = vi.fn();
		const target = document.createElement("section");
		target.dataset.section = "browserChrome";
		target.scrollIntoView = scrollIntoView;
		openChromeAgentsSettings(open);
		expect(open).toHaveBeenCalledWith("browserProfiles");
		document.body.append(target);
		await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "smooth" }));
		target.remove();
	});

	it("sets up Chrome mode and shows how to load the extension in the detected browser", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: notSetUp } as never);
		const post = vi.spyOn(apiClient, "POST").mockResolvedValue({ data: setUp } as never);
		const openBrowser = vi.spyOn(aoBridge.app, "openChromeExtensions").mockResolvedValue(undefined);
		const writeText = vi.fn(async () => undefined);
		Object.assign(navigator, { clipboard: { writeText } });
		renderSection();

		expect(await screen.findByText("Not set up")).toBeInTheDocument();
		expect(screen.getByText(/Only one browser is connected at a time/)).toBeInTheDocument();
		// Only detected browsers are listed.
		expect(screen.queryByText("Google Chrome")).not.toBeInTheDocument();
		expect(screen.queryByText("Load the extension in Brave")).not.toBeInTheDocument();
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: setUp } as never);
		fireEvent.click(screen.getByRole("button", { name: "Set up" }));

		await waitFor(() => expect(post).toHaveBeenCalledWith("/api/v1/browser/chrome"));
		await waitFor(() => expect(openBrowser).toHaveBeenCalledWith("brave"));
		expect(writeText).toHaveBeenCalledWith(base.extensionPath);
		expect(await screen.findByText("Set up · extension not connected")).toBeInTheDocument();
		expect(screen.getByText("Not connected")).toBeInTheDocument();
		expect(screen.getByText("Load the extension in Brave")).toBeInTheDocument();
		expect(screen.getByText(/open brave:\/\/extensions, turn on Developer mode/)).toBeInTheDocument();
		expect(screen.getByText(base.extensionPath)).toBeInTheDocument();
		expect(screen.getByText(base.extensionId)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
	});

	it("shows steps per detected browser, opens none by itself, and removes everything at once", async () => {
		const both = { ...setUp, browsers: [{ ...chrome, registered: true }, { ...brave, registered: true }] };
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { ...both, enabled: false } } as never);
		vi.spyOn(apiClient, "POST").mockResolvedValue({ data: both } as never);
		const remove = vi.spyOn(apiClient, "DELETE").mockResolvedValue({ data: notSetUp } as never);
		const openBrowser = vi.spyOn(aoBridge.app, "openChromeExtensions").mockResolvedValue(undefined);
		renderSection();
		await screen.findByText("Not set up");
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: both } as never);
		fireEvent.click(screen.getByRole("button", { name: "Set up" }));

		expect(await screen.findByText("Load the extension in Google Chrome")).toBeInTheDocument();
		expect(screen.getByText("Load the extension in Brave")).toBeInTheDocument();
		expect(openBrowser).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Remove" }));
		await waitFor(() => expect(remove).toHaveBeenCalledWith("/api/v1/browser/chrome"));
	});

	it("asks to set up a browser that has no registration yet, without removing the others", async () => {
		// Linux: Chrome was set up, then Brave appeared.
		const added = { ...setUp, browsers: [{ ...chrome, registered: true }, brave] };
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: added } as never);
		const post = vi.spyOn(apiClient, "POST").mockResolvedValue({ data: added } as never);
		renderSection();
		expect(await screen.findByText("Needs setup")).toBeInTheDocument();
		expect(screen.getByText("Load the extension in Google Chrome")).toBeInTheDocument();
		expect(screen.queryByText("Load the extension in Brave")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Set up" }));
		await waitFor(() => expect(post).toHaveBeenCalledWith("/api/v1/browser/chrome"));
	});

	it("shows what to do when the browser cannot be opened, and can retry", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: setUp } as never);
		const openBrowser = vi.spyOn(aoBridge.app, "openChromeExtensions").mockRejectedValue(new Error("no Brave"));
		Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } });
		renderSection();
		fireEvent.click(await screen.findByRole("button", { name: "Open Brave" }));
		expect(await screen.findByText(/Couldn't open Brave. Open brave:\/\/extensions yourself/)).toBeInTheDocument();
		expect(openBrowser).toHaveBeenCalledOnce();
	});

	it("says when the build has no extension instead of showing load steps", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: { ...setUp, extensionBundled: false } } as never);
		renderSection();
		expect(await screen.findByText("This Ayo build does not include the extension.")).toBeInTheDocument();
		expect(screen.queryByText("Load the extension in Brave")).not.toBeInTheDocument();
	});

	it("reports a connected extension without load instructions", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: connected } as never);
		renderSection();
		expect(await screen.findByText("Connected · extension 0.1.0")).toBeInTheDocument();
		expect(screen.getByText("Connected")).toBeInTheDocument();
		expect(screen.queryByText("Load the extension in Brave")).not.toBeInTheDocument();
		expect(screen.queryByText(base.extensionPath)).not.toBeInTheDocument();
	});

	it("shows setup failures", async () => {
		vi.spyOn(apiClient, "GET").mockResolvedValue({ data: notSetUp } as never);
		vi.spyOn(apiClient, "POST").mockResolvedValue({
			error: { error: { code: "BROWSER_CHROME_SETUP_FAILED", message: "google Chrome user data was not found" } },
		} as never);
		renderSection();
		await screen.findByText("Not set up");
		fireEvent.click(screen.getByRole("button", { name: "Set up" }));
		expect(await screen.findByText(/Setup failed:/)).toBeInTheDocument();
	});
});
