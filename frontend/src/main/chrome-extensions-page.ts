// chrome:// URLs have no OS handler, so shell.openExternal cannot open them.
// The browser accepts one when it is launched with the URL as an argument.
// Mirrors the browser table in backend/internal/browserchrome/browsers.go.
const BROWSERS = {
	chrome: { page: "chrome://extensions", darwinApp: "Google Chrome", windowsCommand: "chrome", linuxCommand: "google-chrome" },
	brave: { page: "brave://extensions", darwinApp: "Brave Browser", windowsCommand: "brave", linuxCommand: "brave-browser" },
};

export type ExtensionsBrowser = keyof typeof BROWSERS;

export type ChromeCommandRunner = (file: string, args: string[]) => Promise<unknown>;

export function chromeExtensionsPageCommand(platform: NodeJS.Platform, browser: ExtensionsBrowser = "chrome"): [string, string[]] {
	// Looked up by own key only: the id arrives over IPC and ends up on a command line.
	const target = Object.hasOwn(BROWSERS, browser) ? BROWSERS[browser] : BROWSERS.chrome;
	if (platform === "darwin") return ["open", ["-a", target.darwinApp, target.page]];
	if (platform === "win32") return ["cmd", ["/c", "start", "", target.windowsCommand, target.page]];
	return [target.linuxCommand, [target.page]];
}

export async function openChromeExtensionsPage(platform: NodeJS.Platform, run: ChromeCommandRunner, browser?: ExtensionsBrowser): Promise<void> {
	const [file, args] = chromeExtensionsPageCommand(platform, browser);
	await run(file, args);
}
