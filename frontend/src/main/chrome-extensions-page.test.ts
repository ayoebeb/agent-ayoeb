import { describe, expect, it, vi } from "vitest";
import { chromeExtensionsPageCommand, openChromeExtensionsPage } from "./chrome-extensions-page";

describe("chrome extensions page", () => {
	it("launches Chrome itself with the page on each platform", () => {
		expect(chromeExtensionsPageCommand("darwin")).toEqual(["open", ["-a", "Google Chrome", "chrome://extensions"]]);
		expect(chromeExtensionsPageCommand("win32")).toEqual(["cmd", ["/c", "start", "", "chrome", "chrome://extensions"]]);
		expect(chromeExtensionsPageCommand("linux")).toEqual(["google-chrome", ["chrome://extensions"]]);
	});

	it("opens Brave's own extensions page", () => {
		expect(chromeExtensionsPageCommand("darwin", "brave")).toEqual(["open", ["-a", "Brave Browser", "brave://extensions"]]);
		expect(chromeExtensionsPageCommand("win32", "brave")).toEqual(["cmd", ["/c", "start", "", "brave", "brave://extensions"]]);
		expect(chromeExtensionsPageCommand("linux", "brave")).toEqual(["brave-browser", ["brave://extensions"]]);
	});

	it("never puts an unknown id on the command line", () => {
		expect(chromeExtensionsPageCommand("win32", "calc & del" as never)).toEqual(chromeExtensionsPageCommand("win32", "chrome"));
		expect(chromeExtensionsPageCommand("linux", "toString" as never)).toEqual(["google-chrome", ["chrome://extensions"]]);
	});

	it("reports a failed launch", async () => {
		const run = vi.fn(async () => {
			throw new Error("Chrome is not installed");
		});
		await expect(openChromeExtensionsPage("darwin", run)).rejects.toThrow("Chrome is not installed");
	});
});
