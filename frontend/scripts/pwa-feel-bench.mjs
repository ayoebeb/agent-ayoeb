// @ts-nocheck
// Measures how the phone app feels, in Chromium with the iPhone 14 Pro Max device
// and a 4x slower CPU. No server: page.route serves the build and fakes the PC.
//
//   node scripts/pwa-feel-bench.mjs <dist-dir> [out.json] [--runs=3]
//
// Numbers (medians over the runs):
//   tapToResponseMs   touch start -> first frame where the tapped thing, or the screen, looks different
//   openChat          dropped frames / long-task time while a chat with 300 messages opens, and how far
//                     the messages jump (px) after they first appear
//   scrollChat        dropped frames while a finger flick scrolls that chat
//   idlePolls         React commits and DOM changes in 10 s with a chat open and the PC saying nothing new
//   sendShowsMs       touch start on Send -> the message shows in the chat
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");

const args = process.argv.slice(2);
const dist = resolve(args.find((a) => !a.startsWith("--")) ?? "dist-pwa");
const outFile = args.filter((a) => !a.startsWith("--"))[1];
const RUNS = Number(args.find((a) => a.startsWith("--runs="))?.slice(7) ?? 3);
const ORIGIN = "https://pwa.test"; // https like the real phone: crypto.randomUUID needs a secure page
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => {
	const s = xs.filter((x) => x !== undefined && x !== null).sort((a, b) => a - b);
	return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
};

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const NOW = "2026-12-22T10:00:00Z";

function makeMessages(count) {
	const out = [];
	for (let i = 1; i <= count; i++) {
		const user = i % 3 === 1;
		const text = user
			? `Please look at step ${i} and tell me what you think about the plan for the login screen.`
			: `Step ${i} is done.\n\n- The **login** form now keeps the typed name\n- The error shows under the field\n- See [the notes](https://example.com/n/${i})\n\n\`\`\`ts\nconst value = ${i};\nexport const next = value + 1;\n\`\`\`\n\nTell me if you want it changed.`;
		out.push({ kind: "message", id: `m${i}`, sequence: i, revision: 1, role: user ? "user" : "assistant", origin: user ? "human" : "provider", text, editAvailable: false, streaming: false, createdAt: NOW });
	}
	return out;
}

const standItem = (n) => ({
	projectId: "mer", projectName: "Mer", sessionId: "mer-orch", id: `item-${n}`, group: "you", category: "decide", title: `Merge the login fix ${n}?`,
	detail: "The fix is reviewed and CI is green.\nMerging closes the issue.", who: "mer-orch", link: "", options: [{ label: "Ship it", recommended: true }, { label: "Wait a day", recommended: false }],
	command: "", confirm: false, answer: "", createdAt: NOW, updatedAt: NOW, revision: "r1", unconfirmed: false,
});
const orchestrator = (id, name) => ({ id, kind: "orchestrator", projectId: id, displayName: name, status: "working", displayStatus: "Working", isTerminated: false, lastEventAt: NOW, createdAt: NOW, updatedAt: NOW, prs: [] });

async function serve(context, state) {
	await context.route(`${ORIGIN}/**`, async (route) => {
		const url = new URL(route.request().url());
		const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
		if (url.pathname.startsWith("/api/v1/")) {
			const p = url.pathname.slice("/api/v1".length);
			if (p === "/identity") return json({});
			if (p === "/stand") return json({ items: [1, 2, 3, 4].map(standItem), auto: [] });
			if (p === "/projects") return json({ projects: [{ id: "mer", name: "Mer", path: "C:/mer", kind: "single_repo", sessionPrefix: "mer", folderMissing: false }] });
			if (p === "/orchestrators") return json({ sessions: [orchestrator("mer-orch", "Mer"), orchestrator("two-orch", "Two"), orchestrator("three-orch", "Three")] });
			if (p === "/sessions") return json({ sessions: [] });
			if (p === "/autopilot") return json({ runs: [] });
			if (/\/conversation$/.test(p)) {
				const limit = Number(url.searchParams.get("limit") ?? 80);
				if (limit === 1) state.polls.last++;
				else state.polls.full++;
				const all = state.messages;
				// The real PC sends at most `limit`; the bench sends the whole long chat so it is stressed.
				const messages = limit === 1 ? all.slice(-1) : all;
				return json({ sessionId: "mer-orch", conversationId: "c1", controller: "ready", messages, turns: [], activities: [] });
			}
			if (/\/conversation\/messages$/.test(p) && route.request().method() === "POST") {
				await sleep(state.sendDelay);
				const body = JSON.parse(route.request().postData() ?? "{}");
				state.messages = [...state.messages, { kind: "message", id: `m${state.messages.length + 1}`, sequence: state.messages.length + 1, revision: 1, role: "user", origin: "human", text: body.text, editAvailable: false, streaming: false, createdAt: NOW }];
				return json({});
			}
			if (/\/autopilot$/.test(p)) return json({ code: "ROUTE_NOT_FOUND", message: "no" }, 404);
			if (/\/workspace\/files$/.test(p)) return json({ files: [] });
			return json({ code: "ROUTE_NOT_FOUND", message: "no" }, 404);
		}
		let rel = url.pathname.replace(/^\/m\//, "").replace(/^\/m$/, "");
		if (rel === "" || !extname(rel)) rel = "index.html";
		try {
			await route.fulfill({ status: 200, contentType: TYPES[extname(rel)] ?? "application/octet-stream", body: await readFile(join(dist, rel)) });
		} catch {
			await route.fulfill({ status: 404, body: "" });
		}
	});
}

// In the page: frame times, long tasks, React commits (through the devtools hook, which a production build also calls) and DOM changes.
const INSTRUMENT = `
(() => {
	window.__errs = []; window.addEventListener("error", (e) => window.__errs.push(String(e.message))); window.addEventListener("unhandledrejection", (e) => window.__errs.push(String(e.reason)));
	const m = (window.__m = { frames: [], long: [], commits: 0, mutations: 0, what: {}, running: false, tap: null, jump: null });
	window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { supportsFiber: true, isDisabled: false, renderers: new Map(), inject(r) { this.renderers.set(1, r); return 1; }, onCommitFiberRoot() { m.commits++; }, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, checkDCE() {} };
	try { new PerformanceObserver((list) => list.getEntries().forEach((e) => m.long.push(e.duration))).observe({ type: "longtask", buffered: true }); } catch {}
	window.addEventListener("DOMContentLoaded", () => new MutationObserver((r) => { m.mutations += r.length; r.forEach((x) => { const k = x.type + ":" + (x.target.nodeType === 1 ? x.target.tagName + "." + String(x.target.className && x.target.className.baseVal !== undefined ? x.target.className.baseVal : x.target.className).slice(0, 40) : "#text") + ":" + (x.attributeName || ""); m.what[k] = (m.what[k] || 0) + 1; }); }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true }));
	window.__frames = (on) => {
		if (!on) { m.running = false; return m.frames.slice(); }
		m.frames = []; m.long = []; m.running = true;
		const loop = (t) => { if (!m.running) return; m.frames.push(t); requestAnimationFrame(loop); };
		requestAnimationFrame(loop);
	};
	// Tabs that are kept but hidden are in the page too: only what can be seen counts.
	const seen = (selector) => [...document.querySelectorAll(selector)].find((e) => getComputedStyle(e).visibility !== "hidden");
	const sig = (selector) => {
		const el = seen(selector);
		const cs = el ? getComputedStyle(el) : null;
		const tab = document.querySelector('.pwa-tab[aria-current="page"]');
		return [cs && cs.transform, cs && cs.opacity, cs && cs.backgroundColor, cs && cs.color, el && getComputedStyle(el, "::before").opacity, document.querySelectorAll('[role="dialog"]').length, tab && tab.textContent, !!el].join("|");
	};
	window.__watchTap = (selector) => {
		m.tap = null;
		const onDown = (e) => {
			window.removeEventListener("pointerdown", onDown, true);
			const t0 = e.timeStamp; const start = sig(selector); m.tap = { t0, first: null };
			const loop = (t) => { if (m.tap.first === null && sig(selector) !== start) m.tap.first = t; if (m.tap.first === null && t - t0 < 2500) requestAnimationFrame(loop); };
			requestAnimationFrame(loop);
		};
		window.addEventListener("pointerdown", onDown, true);
	};
	// How far the messages move after they first show, measured as the distance of the newest message from the bottom edge.
	window.__watchJump = () => {
		m.jump = { total: 0, first: null, last: null, shownAt: null };
		const t0 = performance.now();
		const loop = (t) => {
			const s = document.querySelector(".pwa-messages");
			if (s && s.querySelector(".pwa-msg")) {
				const d = s.scrollHeight - s.scrollTop - s.clientHeight;
				if (m.jump.first === null) { m.jump.first = d; m.jump.shownAt = t - t0; } else m.jump.total += Math.abs(d - m.jump.last);
				m.jump.last = d;
			}
			if (t - t0 < 2500) requestAnimationFrame(loop);
		};
		requestAnimationFrame(loop);
	};
})();`;

async function newPage(browser, state) {
	const context = await browser.newContext({ ...devices["iPhone 14 Pro Max"], serviceWorkers: "block", colorScheme: "dark" });
	await serve(context, state);
	await context.addInitScript(() => localStorage.setItem("ao.pwa.password", "bench"));
	await context.addInitScript(INSTRUMENT);
	const page = await context.newPage();
	const cdp = await context.newCDPSession(page);
	await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
	await page.goto(`${ORIGIN}/m/`);
	await page.waitForSelector(".pwa-tabbar");
	await page.waitForSelector(".pwa-hero, .pwa-list");
	await sleep(600);
	return { context, page, cdp };
}

async function center(page, selector) {
	const box = await page.locator(`${selector} >> visible=true`).first().boundingBox();
	if (!box) throw new Error(`no box for ${selector}`);
	return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function tap(page, cdp, selector, { hold = 120 } = {}) {
	const { x, y } = await center(page, selector);
	await page.evaluate((s) => window.__watchTap(s), selector);
	await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
	await sleep(hold);
	await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	await sleep(250);
	const tapResult = await page.evaluate(() => window.__m.tap);
	return tapResult && tapResult.first !== null ? tapResult.first - tapResult.t0 : null;
}

const dropped = (frames) => {
	let n = 0;
	for (let i = 1; i < frames.length; i++) n += Math.max(0, Math.round((frames[i] - frames[i - 1]) / 16.67) - 1);
	return n;
};
const longMs = (page) => page.evaluate(() => window.__m.long.reduce((a, b) => a + b, 0));

async function openChatRun(browser) {
	const state = { messages: makeMessages(300), polls: { last: 0, full: 0 }, sendDelay: 1500 };
	const { context, page, cdp } = await newPage(browser, state);
	const result = {};
	// Tap on a tab, and on a Stand card (opens a sheet), each measured from touch start.
	result.tapTab = await tap(page, cdp, ".pwa-tab:nth-child(2)");
	await sleep(500);
	await page.evaluate(() => window.__frames(true));
	await page.evaluate(() => window.__watchJump());
	result.tapChat = await tap(page, cdp, ".pwa-row-button");
	// The opening itself: the first 700 ms after the tap.
	await sleep(700);
	const peek = await page.evaluate(() => ({ frames: window.__m.frames.slice(), long: window.__m.long.reduce((a, b) => a + b, 0) }));
	result.openDropped = dropped(peek.frames);
	result.openLongMs = peek.long;
	await sleep(1100);
	const jump = await page.evaluate(() => window.__m.jump);
	result.jumpPx = jump.total + Math.abs((jump.first ?? 0) > 2 ? jump.first : 0);
	result.shownAtMs = jump.shownAt;
	result.atBottom = await page.evaluate(() => { const s = document.querySelector(".pwa-messages"); return s.scrollHeight - s.scrollTop - s.clientHeight < 4; });
	result.domMessages = await page.locator(".pwa-msg").count();

	// Let the whole chat finish drawing (older messages come in while the phone is idle), so scrolling is judged on its own.
	result.allShownMs = await page.evaluate(() => new Promise((resolve) => { const t0 = performance.now(); const tick = () => (document.querySelectorAll(".pwa-msg").length >= 300 && document.querySelectorAll(".pwa-md").length >= 100 ? resolve(performance.now() - t0) : performance.now() - t0 > 90000 ? resolve(-1) : setTimeout(tick, 100)); tick(); }));
	await sleep(300);
	// From the tap until everything is drawn and formatted: the whole price of opening this chat.
	result.totalDropped = dropped(await page.evaluate(() => window.__frames(false)));
	result.totalLongMs = await longMs(page);

	// Scroll: a finger flick down the chat (toward older messages).
	const box = await page.locator(".pwa-messages").boundingBox();
	await page.evaluate(() => window.__frames(true));
	for (let i = 0; i < 3; i++) {
		await cdp.send("Input.synthesizeScrollGesture", { x: box.x + box.width / 2, y: box.y + box.height / 2, yDistance: 700, speed: 1400, gestureSourceType: "touch" });
	}
	await sleep(500);
	const sframes = await page.evaluate(() => window.__frames(false));
	result.scrollDropped = dropped(sframes);
	result.scrollLongMs = await longMs(page);
	result.scrolledAway = await page.evaluate(() => { const s = document.querySelector(".pwa-messages"); return Math.round(s.scrollHeight - s.scrollTop - s.clientHeight); });

	// Idle: the PC says nothing new for 10 s. First wait for the formatted text, so a late-arriving reader is not counted as a poll.
	const mdAt = await page.evaluate(() => new Promise((resolve) => { const t0 = performance.now(); const tick = () => (document.querySelectorAll(".pwa-md").length >= 100 ? resolve(performance.now()) : performance.now() - t0 > 15000 ? resolve(-1) : setTimeout(tick, 50)); tick(); }));
	result.formattedByMs = mdAt;
	await sleep(500);
	await page.evaluate(() => { window.__m.commits = 0; window.__m.mutations = 0; window.__m.what = {}; });
	const before = { ...state.polls };
	await sleep(10_000);
	result.idleCommits = await page.evaluate(() => window.__m.commits);
	result.idleMutations = await page.evaluate(() => window.__m.mutations);
	result.idleWhat = await page.evaluate(() => window.__m.what);
	result.idlePolls = state.polls.last - before.last;
	result.idleFullFetches = state.polls.full - before.full;

	// News: one new message arrives while the reader is at the bottom.
	await page.evaluate(() => { const s = document.querySelector(".pwa-messages"); s.scrollTop = s.scrollHeight; window.__m.commits = 0; window.__m.mutations = 0; window.__m.long = []; });
	state.messages = [...state.messages, ...makeMessages(1).map((m) => ({ ...m, id: "m301", sequence: 301, role: "assistant", text: "A new answer arrived." }))];
	await sleep(4500);
	result.newsCommits = await page.evaluate(() => window.__m.commits);
	result.newsMutations = await page.evaluate(() => window.__m.mutations);
	result.newsLongMs = await longMs(page);
	result.newsFullFetches = state.polls.full;
	result.newsDistFromBottom = await page.evaluate(() => { const s = document.querySelector(".pwa-messages"); return Math.round(s.scrollHeight - s.scrollTop - s.clientHeight); });

	// Send: a message must show at once, before the PC answers.
	await page.evaluate(() => { const s = document.querySelector(".pwa-messages"); s.scrollTop = s.scrollHeight; });
	await page.locator(".pwa-compose textarea").fill("Hello from the bench");
	await page.evaluate(() => {
		window.__m.send = null;
		const done = () => { const all = [...document.querySelectorAll(".pwa-msg")]; return all.some((e) => e.textContent.includes("Hello from the bench")); };
		const onUp = (e) => { window.removeEventListener("pointerup", onUp, true); const t0 = e.timeStamp; const loop = (t) => { if (done()) window.__m.send = t - t0; else if (t - t0 < 3000) requestAnimationFrame(loop); }; requestAnimationFrame(loop); };
		window.addEventListener("pointerup", onUp, true);
	});
	const { x, y } = await center(page, ".pwa-send");
	await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
	await sleep(100);
	await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	await sleep(800);
	await sleep(800);
	result.sendShowsMs = await page.evaluate(() => window.__m.send);
	result.sendErr = await page.evaluate(() => (window.__errs || []).slice(0, 3));
	result.sendDebug = await page.evaluate(() => ({ at: (() => { const b = document.querySelector(".pwa-send").getBoundingClientRect(); const e = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return e && (e.className || e.tagName).toString(); })(), vh: innerHeight, pending: document.querySelectorAll(".pwa-msg-pending").length, draft: document.querySelector(".pwa-compose textarea").value, disabled: document.querySelector(".pwa-send").disabled }));

	// Close: tap Back.
	result.tapBack = await tap(page, cdp, ".pwa-back");
	await context.close();
	return result;
}

async function openSheetRun(browser) {
	const state = { messages: makeMessages(5), polls: { last: 0, full: 0 }, sendDelay: 0 };
	const { context, page, cdp } = await newPage(browser, state);
	const result = {};
	await page.evaluate(() => window.__frames(true));
	result.tapStandCard = await tap(page, cdp, ".pwa-hero-open");
	await sleep(800);
	result.sheetDropped = dropped(await page.evaluate(() => window.__frames(false)));
	result.sheetOpen = (await page.locator('[role="dialog"]').count()) > 0;
	await context.close();
	return result;
}

// --check: how the motion behaves, not how fast it is (run on the "after" build).
async function touchDrag(cdp, from, to, ms, steps = 12) {
	await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
	for (let i = 1; i <= steps; i++) {
		await sleep(ms / steps);
		await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps }] });
	}
	await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}
const sampleTransform = (page, selector, ms) =>
	page.evaluate(([sel, duration]) => new Promise((resolve) => {
		const out = []; const t0 = performance.now();
		const loop = (t) => { const el = document.querySelector(sel); out.push(el ? new DOMMatrix(getComputedStyle(el).transform).m41 + "," + new DOMMatrix(getComputedStyle(el).transform).m42 + "," + getComputedStyle(el).opacity : "gone"); if (t - t0 < duration) requestAnimationFrame(loop); else resolve(out); };
		requestAnimationFrame(loop);
	}), [selector, ms]);

async function runChecks() {
	const results = {};
	const state = () => ({ messages: makeMessages(30), polls: { last: 0, full: 0 }, sendDelay: 0 });
	const browser = await chromium.launch({ executablePath: process.env.BENCH_CHROMIUM || undefined });
	{
		const { context, page, cdp } = await newPage(browser, state());
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
		await page.locator(".pwa-tab:nth-child(2) >> visible=true").first().tap();
		await sleep(300);
		// Opening a chat: the view travels in from the right, one frame at a time.
		const open = page.evaluate(() => 0); void open;
		const rowBox = await page.locator(".pwa-row-button >> visible=true").first().boundingBox();
		const sampling = sampleTransform(page, ".pwa-overlay", 700);
		await page.touchscreen.tap(rowBox.x + 40, rowBox.y + 30);
		const samples = await sampling;
		const xs = samples.filter((s) => s !== "gone").map((s) => Number(s.split(",")[0]));
		results.pushStartsOffscreen = xs.length > 0 && Math.max(...xs) > 300;
		results.pushEndsAtRest = xs.at(-1) === 0;
		results.pushFramesInMotion = xs.filter((x) => x > 0.5).length;
		await sleep(200);
		results.historyDepthOpen = await page.evaluate(() => history.state && history.state.ayoDepth);
		// Interrupt: Back is tapped half-way through opening a second time; the view must turn around from where it is.
		await page.locator(".pwa-back").tap();
		await sleep(900);
		results.closedAfterBack = (await page.locator('[role="dialog"]').count()) === 0;
		results.historyDepthAfterBack = await page.evaluate(() => (history.state && history.state.ayoDepth) || 0);
		await page.touchscreen.tap(rowBox.x + 40, rowBox.y + 30);
		await sleep(120);
		const turn = sampleTransform(page, ".pwa-overlay", 600);
		await page.locator(".pwa-back").tap();
		const turnSamples = (await turn).filter((s) => s !== "gone").map((s) => Number(s.split(",")[0]));
		let biggestStep = 0; for (let i = 1; i < turnSamples.length; i++) biggestStep = Math.max(biggestStep, Math.abs(turnSamples[i] - turnSamples[i - 1]));
		results.interruptedBiggestStepPx = Math.round(biggestStep);
		results.interruptedNeverJumps = biggestStep < 430 * 0.35;
		await sleep(900);
		results.closedAfterInterrupt = (await page.locator('[role="dialog"]').count()) === 0;
		// The phone's own back gesture (an iPhone draws it): the view closes at once, with no second animation.
		await page.touchscreen.tap(rowBox.x + 40, rowBox.y + 30);
		await sleep(900);
		await page.evaluate(() => history.back());
		await sleep(80);
		results.systemBackClosesAtOnce = (await page.locator('[role="dialog"]').count()) === 0;
		await context.close();
	}
	{
		// A sheet: pulled down with speed it leaves; pulled a little and let go it comes back.
		const { context, page, cdp } = await newPage(browser, state());
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
		const open = async () => { await page.locator(".pwa-hero-open >> visible=true").first().tap(); await sleep(700); };
		await open();
		let box = await page.locator('[role="dialog"]').boundingBox();
		results.sheetOpen = Boolean(box);
		await touchDrag(cdp, { x: box.x + box.width / 2, y: box.y + 20 }, { x: box.x + box.width / 2, y: box.y + 70 }, 400);
		await sleep(700);
		results.shortSlowPullComesBack = (await page.locator('[role="dialog"]').count()) === 1;
		box = await page.locator('[role="dialog"]').boundingBox();
		await touchDrag(cdp, { x: box.x + box.width / 2, y: box.y + 20 }, { x: box.x + box.width / 2, y: box.y + 140 }, 90);
		await sleep(900);
		results.fastFlickCloses = (await page.locator('[role="dialog"]').count()) === 0;
		results.historyClean = await page.evaluate(() => (history.state && history.state.ayoDepth) || 0);
		// Pulling up on a sheet is resisted: it never leaves its place by more than a fraction of the pull.
		await open();
		box = await page.locator('[role="dialog"]').boundingBox();
		const y0 = box.y;
		await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 200, y: box.y + 20 }] });
		for (let i = 1; i <= 10; i++) { await sleep(15); await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 200, y: box.y + 20 - i * 20 }] }); }
		const pulled = (await page.locator('[role="dialog"]').boundingBox()).y;
		await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
		results.pullUpIsResistedPx = { fingerMoved: 200, sheetMoved: Math.round(y0 - pulled) };
		await context.close();
	}
	{
		// Less motion: the view fades, it does not travel.
		const context = await browser.newContext({ ...devices["iPhone 14 Pro Max"], serviceWorkers: "block", reducedMotion: "reduce" });
		await serve(context, state());
		await context.addInitScript(() => localStorage.setItem("ao.pwa.password", "bench"));
		await context.addInitScript(INSTRUMENT);
		const page = await context.newPage();
		await page.goto(`${ORIGIN}/m/`);
		await page.waitForSelector(".pwa-tabbar");
		await page.locator(".pwa-tab:nth-child(2) >> visible=true").first().tap();
		await sleep(300);
		const sampling = sampleTransform(page, ".pwa-overlay", 400);
		await page.locator(".pwa-row-button >> visible=true").first().tap();
		const samples = (await sampling).filter((s) => s !== "gone");
		results.reducedMotionNeverTravels = samples.every((s) => Number(s.split(",")[0]) === 0);
		results.reducedMotionFades = samples.some((s) => Number(s.split(",")[2]) < 1);
		await context.close();
	}
	{
		// A chat opens on its newest message; a reader further up is left alone when news comes; a sent message pulls to the bottom.
		const st = state();
		const { context, page, cdp } = await newPage(browser, st);
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
		await page.locator(".pwa-tab:nth-child(2) >> visible=true").first().tap();
		await sleep(300);
		await page.locator(".pwa-row-button >> visible=true").first().tap();
		await sleep(900);
		const dist = () => page.evaluate(() => { const s = document.querySelector(".pwa-messages"); return Math.round(s.scrollHeight - s.scrollTop - s.clientHeight); });
		results.opensAtNewest = (await dist()) < 4;
		await page.evaluate(() => { document.querySelector(".pwa-messages").scrollTop = 400; });
		await sleep(200);
		const before = await page.evaluate(() => document.querySelector(".pwa-messages").scrollTop);
		st.messages = [...st.messages, { ...makeMessages(1)[0], id: "m31", sequence: 31, role: "assistant", text: "News while reading higher up." }];
		await sleep(3200);
		results.readerHigherUpNotPulledDown = (await page.evaluate(() => document.querySelector(".pwa-messages").scrollTop)) === before;
		await page.locator(".pwa-compose textarea").fill("one\ntwo\nthree\nfour");
		const grown = await page.evaluate(() => document.querySelector(".pwa-compose textarea").offsetHeight);
		results.messageBoxGrowsWithText = grown > 60;
		await page.locator(".pwa-send").tap();
		await sleep(400);
		results.sendPullsToBottom = (await dist()) < 4;
		await context.close();
	}
	await browser.close();
	console.log(JSON.stringify(results, null, 2));
}
if (args.includes("--check")) {
	await runChecks();
	process.exit(0);
}

const browser = await chromium.launch({ executablePath: process.env.BENCH_CHROMIUM || undefined });
const chat = [];
const sheet = [];
for (let i = 0; i < RUNS; i++) {
	chat.push(await openChatRun(browser));
	sheet.push(await openSheetRun(browser));
	console.error(`run ${i + 1}/${RUNS} done`);
}
await browser.close();

const pick = (rows, key) => median(rows.map((r) => r[key]));
const summary = {
	dist,
	runs: RUNS,
	tapToResponseMs: { tab: pick(chat, "tapTab"), chatRow: pick(chat, "tapChat"), standCard: pick(sheet, "tapStandCard"), sendFingerUpToMessageShown: pick(chat, "sendShowsMs"), backButton: pick(chat, "tapBack") },
	openChat: { droppedFramesInFirst700ms: pick(chat, "openDropped"), longTaskMsInFirst700ms: Math.round(pick(chat, "openLongMs")), droppedFramesUntilAllDrawn: pick(chat, "totalDropped"), longTaskMsUntilAllDrawn: Math.round(pick(chat, "totalLongMs")), jumpPx: pick(chat, "jumpPx"), messagesShownAtMs: pick(chat, "shownAtMs"), endsAtBottom: chat.every((r) => r.atBottom), messagesInDom: pick(chat, "domMessages"), msUntilAll300Drawn: pick(chat, "allShownMs") },
	openSheet: { droppedFrames: pick(sheet, "sheetDropped"), opened: sheet.every((r) => r.sheetOpen) },
	news: { reactCommits: pick(chat, "newsCommits"), domChanges: pick(chat, "newsMutations"), longTaskMs: Math.round(pick(chat, "newsLongMs")), distanceFromBottomPx: pick(chat, "newsDistFromBottom") },
	scrollChat: { droppedFrames: pick(chat, "scrollDropped"), longTaskMs: Math.round(pick(chat, "scrollLongMs")) },
	idlePolls10s: { pollsSeen: pick(chat, "idlePolls"), fullFetches: pick(chat, "idleFullFetches"), reactCommits: pick(chat, "idleCommits"), domChanges: pick(chat, "idleMutations") },
	raw: { chat, sheet },
};
const text = JSON.stringify(summary, null, 2);
if (outFile) await writeFile(outFile, text);
console.log(text);
