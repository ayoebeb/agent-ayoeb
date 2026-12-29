import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { announceUpdate, resetUpdateNotice, shouldShowInstallHint, watchServiceWorkerUpdate } from "./lib/app-notices";
import { correctedHeight, type Measure } from "./lib/viewport";
import { readView, VIEW_KEPT_MS, writeView } from "./lib/view-state";
import { fakePc, message, project, renderApp, session, snapshot, standItem } from "./test-pc";
import { SCREENS, splashName } from "../../scripts/make-phone-splash.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (relative: string) => readFileSync(join(here, relative), "utf8");
const css = read("pwa.css");
const html = read("index.html");

beforeEach(() => {
	window.localStorage.clear();
	window.localStorage.setItem("ao.pwa.password", "secret12");
});

afterEach(() => {
	cleanup();
	resetUpdateNotice();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** The block of a rule, from its selector to the closing brace. */
function rule(selector: string): string {
	const start = css.indexOf(`${selector} {`);
	expect(start, `rule ${selector}`).toBeGreaterThanOrEqual(0);
	return css.slice(start, css.indexOf("}", start));
}

const luminance = (hex: string) => {
	const [r, g, b] = [1, 3, 5].map((index) => {
		const channel = parseInt(hex.slice(index, index + 2), 16) / 255;
		return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrastWithWhite = (hex: string) => 1.05 / (luminance(hex) + 0.05);

describe("under the status bar (installed iPhone app)", () => {
	it("asks iOS to draw the page under a translucent status bar", () => {
		expect(html).toContain('name="apple-mobile-web-app-status-bar-style" content="black-translucent"');
		expect(html).toContain("viewport-fit=cover");
	});

	it("covers the safe area with a strip above every screen, sheet and dialog", () => {
		const strip = rule("body::before");
		expect(strip).toContain("position: fixed");
		expect(strip).toContain("top: 0");
		expect(strip).toContain("height: var(--pwa-top)");
		expect(strip).toContain("pointer-events: none");
		const stripLayer = Number(/z-index:\s*(\d+)/.exec(strip)?.[1]);
		const others = [...css.matchAll(/z-index:\s*(\d+)/g)].map((match) => Number(match[1])).filter((value) => value !== stripLayer);
		expect(Math.max(...others)).toBeLessThan(stripLayer);
		expect(css).toContain("--pwa-top: env(safe-area-inset-top, 0px)");
	});

	it("keeps the strip dark in the light theme too, so the white clock stays readable", () => {
		const light = rule(':root[data-theme="light"]');
		const color = /--pwa-strip:\s*(#[0-9a-f]{6})/i.exec(light)?.[1];
		expect(color).toBeDefined();
		expect(contrastWithWhite(color!)).toBeGreaterThan(7);
		// Dark: it is the page background, so it does not show as a band.
		expect(rule(":root")).toContain("--pwa-strip: var(--background)");
		expect(rule("body::before")).toContain("background: var(--pwa-strip)");
	});

	it("moves each full-height screen's own content below the strip", () => {
		for (const selector of [".pwa-app", ".pwa-overlay", ".pwa-login", ".pwa-lightbox-close", ".pwa-sheet"]) {
			expect(rule(selector), selector).toContain("var(--pwa-top)");
		}
	});
});

describe("start screens", () => {
	it("has one link per iPhone size, each with its picture at the right pixel size", () => {
		const links = [...html.matchAll(/<link rel="apple-touch-startup-image" href="\/splash\/([^"]+)" media="([^"]+)"/g)];
		expect(links).toHaveLength(SCREENS.length);
		for (const [width, height, ratio] of SCREENS as [number, number, number][]) {
			const name = splashName(width, height, ratio);
			const link = links.find((candidate) => candidate[1] === name);
			expect(link, name).toBeDefined();
			expect(link![2]).toBe(`(device-width: ${width}px) and (device-height: ${height}px) and (-webkit-device-pixel-ratio: ${ratio}) and (orientation: portrait)`);
			const png = readFileSync(join(here, "public/splash", name));
			expect(png.readUInt32BE(16)).toBe(width * ratio);
			expect(png.readUInt32BE(20)).toBe(height * ratio);
		}
	});

	it("does not let the service worker keep them (they are only for launching)", () => {
		expect(read("public/sw.js")).not.toContain("splash");
	});
});

describe("the page height on each iPhone (the window can report one status bar too little)", () => {
	// [screen width, screen height, status bar]. 430x932 and 393x852 have a 59 point status bar and a 34 home bar.
	const phones: [number, number, number][] = [
		[430, 932, 59],
		[393, 852, 59],
		[375, 812, 47],
		[375, 667, 20],
	];
	it.each(phones)("%ix%i: puts the page back to the full height", (width, height, bar) => {
		const measure: Measure = { innerWidth: width, innerHeight: height - bar, clientHeight: height - bar, screenWidth: width, screenHeight: height, standalone: true };
		expect(correctedHeight(measure)).toBe(height);
		expect(correctedHeight({ ...measure, innerHeight: height, clientHeight: height })).toBeUndefined();
	});
});

describe("where you were", () => {
	it("remembers the tab and the open chat, and nothing else", () => {
		writeView({ tab: "chats", chat: { sessionId: "mer-orch", title: "Mer orchestrator" } }, 5_000);
		expect(readView(6_000)).toEqual({ tab: "chats", chat: { sessionId: "mer-orch", title: "Mer orchestrator" } });
		expect(Object.keys(JSON.parse(window.localStorage.getItem("ao.pwa.view")!)).sort()).toEqual(["at", "chat", "tab"]);
	});

	it("starts on the Stand after many hours away, or with unreadable data", () => {
		writeView({ tab: "workers" }, 5_000);
		expect(readView(5_000 + VIEW_KEPT_MS + 1)).toEqual({ tab: "stand" });
		window.localStorage.setItem("ao.pwa.view", "{not json");
		expect(readView()).toEqual({ tab: "stand" });
		window.localStorage.setItem("ao.pwa.view", JSON.stringify({ tab: "elsewhere", at: Date.now() }));
		expect(readView()).toEqual({ tab: "stand" });
	});
});

const routes = {
	"GET /api/v1/identity": { hostId: "h_1" },
	"GET /api/v1/projects": { projects: [project("mer", "Mer")] },
	"GET /api/v1/orchestrators": { sessions: [session({ id: "mer-orch", kind: "orchestrator", displayName: "Mer orchestrator", lastEventAt: "2026-12-22T09:00:00Z" })] },
	"GET /api/v1/sessions": { sessions: [] },
	"GET /api/v1/stand": { items: [standItem()], auto: [] },
	"GET /api/v1/autopilot": { runs: [] },
	"GET /api/v1/sessions/mer-orch/conversation": snapshot([message(1, "user", "Status?")]),
};

describe("coming back after the phone slept", () => {
	it("opens the same tab and the same chat that were open", async () => {
		fakePc(routes);
		writeView({ tab: "chats", chat: { sessionId: "mer-orch", title: "Mer orchestrator" } });
		renderApp();
		expect(await screen.findByRole("dialog", { name: "Mer orchestrator" })).toBeInTheDocument();
		await waitFor(() => expect(screen.getByRole("button", { name: /^Chats/ })).toHaveAttribute("aria-current", "page"));
	});

	it("saves the tab you move to, and forgets the chat once you leave it", async () => {
		fakePc(routes);
		renderApp();
		await userEvent.click(await screen.findByRole("button", { name: /^Workers/ }));
		await waitFor(() => expect(readView().tab).toBe("workers"));
		expect(readView().chat).toBeUndefined();
	});

	it("never keeps what is in the chat", async () => {
		fakePc(routes);
		writeView({ tab: "chats", chat: { sessionId: "mer-orch", title: "Mer orchestrator" } });
		renderApp();
		await screen.findByRole("dialog", { name: "Mer orchestrator" });
		await screen.findByText("Status?");
		expect(window.localStorage.getItem("ao.pwa.view")).not.toContain("Status?");
	});
});

describe("coming back to the app (no real window focus on iOS, only the page becoming visible)", () => {
	it("asks the PC for news again when the page becomes visible", async () => {
		const calls = fakePc(routes);
		renderApp();
		await screen.findByRole("button", { name: /^Chats/ });
		await waitFor(() => expect(calls.some((call) => call.path === "/api/v1/stand")).toBe(true));
		const before = calls.filter((call) => call.path === "/api/v1/stand").length;
		const state = vi.spyOn(document, "visibilityState", "get");
		state.mockReturnValue("hidden"); // the phone is locked
		act(() => void document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
		state.mockReturnValue("visible"); // and unlocked again
		act(() => void document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
		await waitFor(() => expect(calls.filter((call) => call.path === "/api/v1/stand").length).toBeGreaterThan(before));
	});
});

describe("calm messages", () => {
	it("says so when the phone has no connection, and stops saying it when it is back", async () => {
		fakePc(routes);
		renderApp();
		await screen.findByRole("button", { name: /^Chats/ });
		expect(screen.queryByText(/No connection on this phone/)).toBeNull();
		vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
		act(() => void window.dispatchEvent(new Event("offline")));
		expect(await screen.findByText("No connection on this phone. Ayo reconnects by itself.")).toBeInTheDocument();
		vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
		act(() => void window.dispatchEvent(new Event("online")));
		await waitFor(() => expect(screen.queryByText(/No connection on this phone/)).toBeNull());
	});

	it("offers a new version without reloading by itself, and lets you say later", async () => {
		fakePc(routes);
		const reload = vi.fn();
		vi.stubGlobal("location", { ...window.location, reload });
		renderApp();
		await screen.findByRole("button", { name: /^Chats/ });
		act(() => announceUpdate());
		expect(await screen.findByText("A new version of Ayo is ready.")).toBeInTheDocument();
		expect(reload).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Later" }));
		expect(screen.queryByText("A new version of Ayo is ready.")).toBeNull();
		expect(reload).not.toHaveBeenCalled();
	});

	it("reloads only when you tap Reload", async () => {
		fakePc(routes);
		const reload = vi.fn();
		vi.stubGlobal("location", { ...window.location, reload });
		renderApp();
		await screen.findByRole("button", { name: /^Chats/ });
		act(() => announceUpdate());
		await userEvent.click(await screen.findByRole("button", { name: "Reload" }));
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("counts a new worker as an update only when the page already had one", () => {
		const listeners: Record<string, () => void> = {};
		const container = {
			controller: {} as ServiceWorker | null,
			addEventListener: (name: string, listener: () => void) => void (listeners[name] = listener),
			removeEventListener: () => undefined,
		};
		const seen = vi.fn();
		watchServiceWorkerUpdate(container as never, seen);
		listeners.controllerchange!();
		expect(seen).toHaveBeenCalledTimes(1);

		const first = vi.fn();
		watchServiceWorkerUpdate({ ...container, controller: null } as never, first);
		listeners.controllerchange!(); // the first install claims the page
		expect(first).not.toHaveBeenCalled();
		listeners.controllerchange!(); // a later one is an update
		expect(first).toHaveBeenCalledTimes(1);
	});
});

describe("how to add the app to the Home Screen", () => {
	const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";

	it("shows in Safari on an iPhone, not in the installed app or on other devices, and not again once closed", () => {
		expect(shouldShowInstallHint({ userAgent: safari, standalone: false })).toBe(true);
		expect(shouldShowInstallHint({ userAgent: safari, standalone: true })).toBe(false);
		expect(shouldShowInstallHint({ userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/130", standalone: undefined })).toBe(false);
		expect(shouldShowInstallHint({ userAgent: safari, standalone: false }, { getItem: () => "1" })).toBe(false);
	});

	it("is a line with a Got it button that remembers it was closed", async () => {
		fakePc(routes);
		vi.spyOn(navigator, "userAgent", "get").mockReturnValue(safari);
		Object.defineProperty(navigator, "standalone", { value: false, configurable: true });
		try {
			renderApp();
			expect(await screen.findByText(/tap Share, then Add to Home Screen/)).toBeInTheDocument();
			await userEvent.click(screen.getByRole("button", { name: "Got it" }));
			expect(screen.queryByText(/Add to Home Screen/)).toBeNull();
			expect(window.localStorage.getItem("ao.pwa.install-hint-closed")).toBe("1");
		} finally {
			delete (navigator as { standalone?: boolean }).standalone;
		}
	});
});
