import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";

// The installed iPhone app must never end below its window. Two real states are checked in a real browser:
//  - the window starts BELOW the clock (top inset 0, innerHeight 873 on a 932 screen): the page must fit that window;
//  - the page is drawn behind the clock (top inset 59, innerHeight 932): it must fit too.
// The PWA is built once into a temp folder and served from memory through route(), so no server is needed.

const ORIGIN = "https://ayo.test";
const out = mkdtempSync(join(tmpdir(), "ayo-pwa-"));
const now = Date.now();
const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

const project = { id: "kas", name: "Kassa", kind: "single_repo", path: "x", sessionPrefix: "ks", folderMissing: false };
const session = {
	id: "kas-orch", projectId: "kas", kind: "orchestrator", displayName: "Kassa", status: "idle", mode: "chat", isPinned: false, isTerminated: false, needsResume: false,
	activity: { lastActivityAt: iso(1), state: "x" }, autoInjectCI: false, autoInjectReview: false, autoReviewEnabled: false, chatProviderPreserved: false, createdAt: iso(300),
	displayStatus: "Idle", kanbanColumn: "building", lastEventAt: iso(1), outputType: "none", prs: [], statusReadiness: "ready", terminateOnPrMerge: false, updatedAt: iso(2), workspacePublished: false,
};
const item = {
	id: "q1", projectId: "kas", projectName: "Kassa", sessionId: "kas-orch", category: "decide", title: "Welke provider?", detail: "", answer: "", command: "", confirm: false, createdAt: iso(20),
	group: "you", link: "", options: [{ label: "Mollie", recommended: true }, { label: "Stripe", recommended: false }], revision: "1", unconfirmed: false, updatedAt: iso(20), who: "",
};
const message = (n: number, role: string, text: string) => ({ id: `m${n}`, kind: "message", role, text, sequence: n, revision: 1, streaming: false, createdAt: iso(10 - n), editAvailable: false, origin: "human" });

function answer(path: string): unknown {
	if (path === "/api/v1/stand") return { items: [item], auto: [] };
	if (path === "/api/v1/projects") return { projects: [project] };
	if (path === "/api/v1/orchestrators") return { sessions: [session] };
	if (path === "/api/v1/sessions") return { sessions: [] };
	if (path === "/api/v1/autopilot") return { runs: [] };
	if (path === "/api/v1/agents/accounts") return { accounts: [] };
	if (path === "/api/v1/agents/accounts/limit-prompts") return { prompts: [] };
	if (/\/conversation$/.test(path)) {
		const messages = [message(1, "user", "Hoi"), message(2, "assistant", "Hallo, wat kan ik doen?")];
		return { sessionId: "x", controller: "ready", messages, hasMoreBefore: false, activities: [], turns: [], latestSequence: 2, mode: "chat", settings: {}, conversationId: "c", branchedFromEarlierMessage: false, continueTurnId: "", nativeForkAvailableAfterSequence: 0 };
	}
	return {};
}

async function serve(page: Page): Promise<void> {
	await page.route(`${ORIGIN}/**`, async (route: Route) => {
		const url = new URL(route.request().url());
		if (url.pathname.startsWith("/api/")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer(url.pathname)) });
		const file = join(out, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
		if (!existsSync(file)) return route.fulfill({ status: 404, body: "" });
		const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
		return route.fulfill({ status: 200, contentType: types[extname(file)] ?? "application/octet-stream", body: readFileSync(file) });
	});
}

test.beforeAll(async () => {
	test.setTimeout(120_000);
	// vite is ESM-only, so it is loaded with a dynamic import.
	const { build } = await import("vite");
	await build({ configFile: join(__dirname, "../vite.pwa.config.ts"), build: { outDir: out, emptyOutDir: true }, logLevel: "silent" });
});

test.afterAll(() => {
	rmSync(out, { recursive: true, force: true });
});

const states = [
	{ name: "the window starts below the clock (top inset 0)", window: { width: 430, height: 873 }, top: 0 },
	{ name: "the page is drawn behind the clock (top inset 59)", window: { width: 430, height: 932 }, top: 59 },
];

for (const state of states) {
	test(`iPhone installed app: everything at the bottom fits the window: ${state.name}`, async ({ browser }) => {
		const context = await browser.newContext({ viewport: state.window, screen: { width: 430, height: 932 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: "block" });
		const page = await context.newPage();
		await page.addInitScript(() => {
			Object.defineProperty(navigator, "standalone", { get: () => true });
			localStorage.setItem("ao.pwa.password", "geheim12");
		});
		const cdp = await context.newCDPSession(page);
		await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: state.top, bottom: 34, left: 0, right: 0 } } as never);
		await serve(page);
		await page.goto(`${ORIGIN}/`);

		const fits = async (locator: ReturnType<Page["locator"]>, label: string) => {
			const box = await locator.boundingBox();
			expect(box, `${label} is on the page`).not.toBeNull();
			const height = await page.evaluate(() => window.innerHeight);
			expect(box!.y + box!.height, `${label} ends inside the window`).toBeLessThanOrEqual(height + 0.5);
			expect(box!.height, `${label} is at least 44 pt high`).toBeGreaterThanOrEqual(44);
		};

		// The app itself, and the tab bar with its labels.
		await expect(page.getByRole("heading", { name: "Welke provider?" })).toBeVisible();
		const appBottom = await page.locator("#pwa-app").evaluate((element) => element.getBoundingClientRect().bottom);
		const windowHeight = await page.evaluate(() => window.innerHeight);
		expect(appBottom).toBeLessThanOrEqual(windowHeight + 0.5);
		const bar = page.getByRole("navigation", { name: "Hoofdmenu" });
		for (const name of [/Voor jou/, /Chats/, /Projecten/]) await fits(bar.getByRole("button", { name }), `tab ${String(name)}`);

		// The answer sheet's Verstuur.
		await page.getByRole("button", { name: "Zelf typen" }).click();
		const sheet = page.getByRole("dialog", { name: "Jouw antwoord" });
		await expect(sheet).toBeVisible();
		await page.waitForTimeout(600);
		await fits(sheet.getByRole("button", { name: "Verstuur" }), "Verstuur in the answer sheet");
		await page.keyboard.press("Escape");
		await expect(sheet).toBeHidden();

		// The chat: text box and send button.
		await bar.getByRole("button", { name: /Chats/ }).click();
		await page.getByRole("button", { name: /Kassa/ }).first().click();
		await expect(page.getByText("Hallo, wat kan ik doen?")).toBeVisible();
		await page.waitForTimeout(600);
		await fits(page.getByLabel("Bericht"), "the chat text box");
		await fits(page.getByRole("button", { name: "Verstuur" }), "Verstuur in the chat");
		await context.close();
	});
}
