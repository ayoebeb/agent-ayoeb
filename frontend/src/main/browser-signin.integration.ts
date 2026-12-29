import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import path from "node:path";
import { app, BrowserWindow, WebContentsView } from "electron";
import type { AgentBrowserRuntime } from "./agent-browser-runtime";
import { createBrowserLoginStore } from "./browser-login-store";
import { createBrowserSignIn } from "./browser-signin";
import { createBrowserViewHost } from "./browser-view-host";
import type { BrowserSignInState } from "../shared/browser-signin";

// Drives real Chromium through the real sign-in coordinator and browser view
// host against local login pages (loopback only, made-up logins). It covers the
// outcomes an agent can get and every way an agent could try to read the typed
// password back. Nothing here touches the real data folder or the system key
// store: the saved logins use a fake cipher in a temporary folder.

function requiredEnvironmentVariable(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

const workRoot = requiredEnvironmentVariable("AO_BROWSER_SIGNIN_WORK_DIR");
app.setPath("userData", path.join(workRoot, "user-data"));

const SECRET = "made-up-Passw0rd!";
const WRONG = "made-up-wrong-guess";
const CODE = "424242";
const ACCOUNT = "ann";

type Fixture = { server: Server; base: string; posts: string[]; gets: string[]; close: () => void };

async function startFixture(): Promise<Fixture> {
	const posts: string[] = [];
	const gets: string[] = [];
	let frameOtherBase = "";
	const readBody = (request: IncomingMessage) =>
		new Promise<URLSearchParams>((resolve) => {
			let body = "";
			request.on("data", (chunk) => (body += chunk));
			request.on("end", () => resolve(new URLSearchParams(body)));
		});
	const loginPage = (action: string, note = "") => `<!doctype html><title>Login</title>
		<form method="post" action="${action}">
			<input id="user" name="user" type="text" autocomplete="username">
			<input id="pass" name="pass" type="password" autocomplete="current-password">
			<button type="button" id="eye" onclick="document.getElementById('pass').type='text'">show</button>
			<button id="go" type="submit">Sign in</button>
		</form>${note}`;
	const server = createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", "http://fixture");
		const send = (status: number, headers: Record<string, string>, body: string) => {
			response.writeHead(status, { ...headers, connection: "close" });
			response.end(body);
		};
		const html = { "content-type": "text/html; charset=utf-8" };
		const signedIn = String(request.headers.cookie).includes("session=ok");
		if (request.method === "GET") gets.push(url.pathname);
		if (url.pathname === "/login" && request.method === "GET") {
			send(200, html, loginPage(url.search.includes("code") ? "/login?code=1" : "/login"));
			return;
		}
		if (url.pathname === "/login" && request.method === "POST") {
			const form = await readBody(request);
			posts.push(`login:${form.get("user")}`);
			const ok = form.get("user") === ACCOUNT && form.get("pass") === SECRET;
			if (!ok) {
				send(200, html, loginPage("/login", `<p id="note">Wrong login</p>`));
				return;
			}
			if (url.search.includes("code")) {
				send(302, { location: "/code", "set-cookie": "half=ok; Path=/; HttpOnly" }, "");
				return;
			}
			send(302, { location: "/home", "set-cookie": "session=ok; Path=/; HttpOnly" }, "");
			return;
		}
		if (url.pathname === "/code" && request.method === "GET") {
			send(200, html, `<!doctype html><title>Code</title><form method="post" action="/code">
				<input id="otp" name="otp" type="text" autocomplete="one-time-code"><button type="submit">Verify</button></form>`);
			return;
		}
		if (url.pathname === "/code" && request.method === "POST") {
			const form = await readBody(request);
			posts.push("code");
			if (form.get("otp") === CODE) send(302, { location: "/home", "set-cookie": "session=ok; Path=/; HttpOnly" }, "");
			else send(200, html, `<!doctype html><title>Code</title><form method="post" action="/code"><input name="otp" autocomplete="one-time-code"><button>Verify</button></form>`);
			return;
		}
		if (url.pathname === "/home") {
			if (!signedIn) {
				send(302, { location: "/login" }, "");
				return;
			}
			send(200, html, "<!doctype html><title>Home</title><h1>Welcome</h1>");
			return;
		}
		if (url.pathname === "/frame-same") {
			send(200, html, `<!doctype html><title>Frame</title><iframe src="/login" width="400" height="200"></iframe>`);
			return;
		}
		if (url.pathname === "/frame-other") {
			send(200, html, `<!doctype html><title>Frame</title><iframe src="${frameOtherBase}/login" width="400" height="200"></iframe>`);
			return;
		}
		if (url.pathname === "/set-frame-other" && url.searchParams.get("base")) {
			frameOtherBase = url.searchParams.get("base") ?? "";
			send(200, { "content-type": "text/plain" }, "ok");
			return;
		}
		if (url.pathname === "/clear") {
			send(200, { "content-type": "text/plain", "set-cookie": "session=; Path=/; Max-Age=0" }, "cleared");
			return;
		}
		send(404, { "content-type": "text/plain" }, "not found");
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("test server did not expose a TCP address");
	return {
		server,
		base: `http://127.0.0.1:${address.port}`,
		posts,
		gets,
		close: () => {
			server.close();
			server.closeAllConnections();
		},
	};
}

type SignInResult = { pending?: boolean; outcome?: string; reason?: string };

async function run(): Promise<void> {
	await app.whenReady();
	const main = await startFixture();
	const other = await startFixture();
	await fetch(`${main.base}/set-frame-other?base=${encodeURIComponent(other.base)}`);

	const window = new BrowserWindow({ show: true, width: 800, height: 600 });
	await window.loadURL("data:text/html,<title>AO sign-in integration host</title>");

	// A cipher that is not secret at all: the point is that the file holds
	// something that is not the password in the clear.
	const cipher = {
		encrypt: (value: string) => Buffer.from(value.split("").reverse().join(""), "utf8").toString("base64"),
		decrypt: (value: string) => Buffer.from(value, "base64").toString("utf8").split("").reverse().join(""),
	};
	const loginsFile = path.join(workRoot, "browser-logins.json");
	const store = createBrowserLoginStore({ filePath: loginsFile, cipher: () => cipher as never });
	const published: BrowserSignInState[] = [];
	const opened: string[] = [];
	const projects: Record<string, { id: string; name: string }> = {
		"session-a": { id: "project-alpha", name: "Alpha" },
		"session-b": { id: "project-beta", name: "Beta" },
	};
	let clockSkew = 0;
	const signIn = createBrowserSignIn({
		store,
		lookupProject: async (sessionId) => projects[sessionId],
		publish: (state) => published.push(JSON.parse(JSON.stringify(state)) as BrowserSignInState),
		openBrowserPanel: (sessionId) => opened.push(sessionId),
		ownerPresent: () => true,
		// The tests skew this clock to prove that a permission expires after ten minutes.
		now: () => Date.now() + clockSkew,
	});

	const views: Record<string, WebContentsView> = {};
	let lastView: WebContentsView | undefined;
	const TrackedView = function (options: ConstructorParameters<typeof WebContentsView>[0]) {
		lastView = new WebContentsView(options);
		return lastView;
	} as unknown as typeof WebContentsView;

	const runtimeCalls: string[] = [];
	const runtime = {
		runAction: async (sessionId: string, action: string, args: Record<string, unknown>) => {
			runtimeCalls.push(action);
			if (action === "open") {
				await (views[sessionId] ?? lastView)!.webContents.loadURL(String(args.url));
				if (lastView && !views[sessionId]) views[sessionId] = lastView;
				return {};
			}
			if (action === "tab-select") return {};
			if (action === "snapshot") return { snapshot: "- document" };
			// Any other action reaching here means the page could be read.
			return {};
		},
		closeSession: async () => undefined,
		dispose: async () => undefined,
	} as unknown as AgentBrowserRuntime;

	const preloadPath = path.join(workRoot, "empty-preload.cjs");
	writeFileSync(preloadPath, "");
	const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
	const host = createBrowserViewHost({
		mainWindow: {
			contentView: window.contentView,
			getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
		} as never,
		shellWebContents: {
			id: 1, getZoomFactor: () => 1, focus: () => undefined, send: () => undefined, on: () => undefined,
		} as never,
		ipcMain: {
			handle: (channel: string, handler: (...args: unknown[]) => unknown) => ipcHandlers.set(channel, handler),
			on: () => undefined,
			removeHandler: () => undefined,
			off: () => undefined,
		} as never,
		shell: { openExternal: async () => undefined },
		WebContentsView: TrackedView,
		annotatePreloadPath: preloadPath,
		rendererOrigin: "http://127.0.0.1:1",
		agentBrowserRuntime: runtime,
		browserSignIn: signIn,
		resolveSessionProject: async (sessionId: string) => projects[sessionId],
	});

	const execute = (sessionId: string, action: string, args: Record<string, unknown> = {}) =>
		host.execute(sessionId, action, args) as Promise<Record<string, unknown>>;
	const pass = (name: string) => process.stdout.write(`browser sign-in integration: ${name} passed\n`);
	const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
	const until = async <T>(read: () => T | undefined | false, what: string, timeoutMs = 15_000): Promise<T> => {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const value = read();
			if (value) return value;
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
			await sleep(25);
		}
	};
	const expectCode = async (promise: Promise<unknown>, code: string): Promise<void> => {
		try {
			await promise;
		} catch (error) {
			assert.equal((error as { code?: string }).code, code, `expected ${code}, got ${String(error)}`);
			return;
		}
		throw new Error(`expected ${code}, but the command succeeded`);
	};
	const contentsOf = (sessionId: string) => {
		const view = views[sessionId];
		if (!view) throw new Error(`no view for ${sessionId}`);
		return view.webContents;
	};
	const open = async (sessionId: string, url: string) => {
		await execute(sessionId, "open", { url });
		// The first open of a session creates its view.
		if (!views[sessionId] && lastView) views[sessionId] = lastView;
	};
	const logout = async (sessionId: string, base: string) => {
		await contentsOf(sessionId).session.clearStorageData();
		await open(sessionId, `${base}/login`);
	};
	/** What an agent's `ao browser sign-in` does: poll until it is not pending. */
	const agentSignIn = async (sessionId: string, args: Record<string, unknown> = {}): Promise<SignInResult> => {
		for (;;) {
			const result = (await execute(sessionId, "sign-in", { waitMs: 1_000, ...args })) as SignInResult;
			if (!result.pending) return result;
		}
	};
	const card = (sessionId: string) => signIn.state().cards.find((item) => item.sessionId === sessionId);
	/** What the owner does: wait for the card, then answer it the way the card does. */
	const ownerAnswers = async (sessionId: string, answer: (id: string) => Parameters<typeof signIn.answer>[0]) => {
		const open = await until(() => card(sessionId), "a sign-in card");
		await sleep(400); // the card refuses an answer that comes before a person could have read it
		await signIn.answer(answer(open.id));
	};
	/** What an agent's `ao browser sign-in ask-code` / `enter-code` do: poll until it is not pending. */
	const agentCode = async (sessionId: string, step: "code-ask" | "code-enter", args: Record<string, unknown> = {}): Promise<SignInResult> => {
		for (;;) {
			const result = (await execute(sessionId, "sign-in", { step, waitMs: 1_000, ...args })) as SignInResult;
			if (!result.pending) return result;
		}
	};
	/** Signs in with the typed password up to the page that asks for a one-time code. */
	const reachCodeStep = async (sessionId: string) => {
		clockSkew += 61_000; // a minute passes: the per-minute request limit starts again
		await logout(sessionId, other.base);
		await open(sessionId, `${other.base}/login?code=1`);
		const first = agentSignIn(sessionId);
		await ownerAnswers(sessionId, (id) => ({ id, action: "submit", account: ACCOUNT, password: SECRET, save: true, auto: false }));
		assert.deepEqual(await first, { outcome: "needs_code" });
		assert.match(contentsOf(sessionId).getURL(), /\/code$/);
	};
	const codePosts = () => other.posts.filter((entry) => entry === "code").length;
	const tabSealed = async (sessionId: string): Promise<boolean> => {
		const before = runtimeCalls.length;
		try {
			await execute(sessionId, "snapshot");
		} catch (error) {
			if ((error as { code?: string }).code === "BROWSER_TAB_SEALED") return true;
			throw error;
		}
		return runtimeCalls.length === before;
	};
	const dumpOf = (value: unknown) => JSON.stringify(value);

	try {
		// 1. A first sign-in: typed on the card, saved, signed in, and never seen by the agent.
		await open("session-a", `${main.base}/login`);
		const first = agentSignIn("session-a");
		await ownerAnswers("session-a", (id) => ({ id, action: "submit", account: ACCOUNT, password: SECRET, save: true, auto: false }));
		assert.deepEqual(await first, { outcome: "signed_in" });
		assert.match(contentsOf("session-a").getURL(), /\/home$/);
		assert.equal(store.list().length, 1, "the login was saved");
		assert.equal(await tabSealed("session-a"), false, "the tab is readable again after the page moved on");
		assert.equal(dumpOf(published).includes(SECRET), false, "no card state ever carried the password");
		assert.equal(readFileSync(loginsFile, "utf8").includes(SECRET), false, "the file does not hold the password in the clear");
		pass("typed sign-in, saved");

		// 2. A saved login: one click, no typing. The card shows site and account only.
		await logout("session-a", main.base);
		const second = agentSignIn("session-a");
		const savedCard = await until(() => card("session-a"), "the saved login card");
		assert.equal(savedCard.kind, "saved");
		assert.deepEqual(savedCard.accounts.map((item) => item.account), [ACCOUNT]);
		assert.equal(dumpOf(savedCard).includes(SECRET), false);
		await ownerAnswers("session-a", (id) => ({ id, action: "submit", loginId: savedCard.accounts[0]!.id, auto: true }));
		assert.deepEqual(await second, { outcome: "signed_in" });
		pass("saved login");

		// 3. By itself: in this project, on this exact origin, no card. Another project still asks.
		await logout("session-a", main.base);
		const publishedBefore = published.length;
		assert.deepEqual(await agentSignIn("session-a"), { outcome: "signed_in" });
		assert.equal(published.slice(publishedBefore).some((state) => state.cards.length > 0), false, "no card for a login that signs in by itself");
		assert.ok(signIn.state().notices.some((notice) => notice.host === "127.0.0.1"), "the chat shows a small 'signed in' line");
		await open("session-b", `${main.base}/login`);
		const otherProject = agentSignIn("session-b");
		await until(() => card("session-b"), "a card in the other project");
		await ownerAnswers("session-b", (id) => ({ id, action: "decline" }));
		assert.deepEqual(await otherProject, { outcome: "declined" });
		pass("by itself, per project");

		// 4. Another origin (another port) does not get the saved login.
		await open("session-a", `${other.base}/login`);
		const crossOrigin = agentSignIn("session-a");
		const typedCard = await until(() => card("session-a"), "a first-time card on the other origin");
		assert.equal(typedCard.kind, "password", "a saved login works only on its exact origin");
		assert.equal(typedCard.accounts.length, 0);

		// 5. Read-back attempts while the card is open: every one is refused and none reaches the page.
		const callsBefore = runtimeCalls.length;
		for (const [action, args] of [
			["get", { property: "value", ref: "e1" }],
			["get", { property: "text" }],
			["snapshot", {}],
			["act", { ref: "e1", action: "click" }],
			["click", { ref: "e1" }],
			["fill", { ref: "e1", value: "x" }],
			["screenshot", {}],
			["console", {}],
			["errors", {}],
			["network-start", {}],
			["network-list", {}],
			["frame", {}],
			["dialog", {}],
			["devtools-open", {}],
			["wait", { text: "Wrong login" }],
			["wait", { fn: "document.querySelector('#pass').value" }],
		] as const) {
			await expectCode(execute("session-a", action, { ...args }), "BROWSER_TAB_SEALED");
		}
		assert.equal(runtimeCalls.length, callsBefore, "no read-back command reached the page");
		// An agent cannot answer, open or change the card with its own arguments.
		const stillPending = (await execute("session-a", "sign-in", { waitMs: 1_000, password: SECRET, account: ACCOUNT, answer: "submit", save: true, auto: true })) as SignInResult;
		assert.equal(stillPending.pending, true, "the agent's arguments did not answer the card");
		assert.equal(card("session-a")?.id, typedCard.id);
		assert.equal(store.list().length, 1, "no login was saved by the agent");
		pass("read-back attempts refused while a card is open");

		// 6. Wrong password: reported once, never retried, the field is cleared and the next card says so.
		const attemptsBefore = other.posts.length;
		await ownerAnswers("session-a", (id) => ({ id, action: "submit", account: ACCOUNT, password: WRONG, save: true, auto: true }));
		const wrong = await crossOrigin;
		assert.equal(wrong.outcome, "wrong_password");
		assert.equal(other.posts.length - attemptsBefore, 1, "the site was tried exactly once");
		const afterWrong = await contentsOf("session-a").executeJavaScript(
			`(() => { const p = document.getElementById('pass'); return p ? [p.value, p.type] : null })()`,
			true,
		);
		assert.deepEqual(afterWrong, ["", "password"], "the typed password is gone from the page");
		assert.equal(dumpOf(published).includes(WRONG), false);
		const again = agentSignIn("session-a");
		const retryCard = await until(() => card("session-a"), "the card after a wrong password");
		assert.equal(retryCard.error, "wrong_password");
		assert.equal(retryCard.kind, "password");
		await ownerAnswers("session-a", (id) => ({ id, action: "decline" }));
		assert.deepEqual(await again, { outcome: "declined" });
		pass("wrong password");

		// 7. The sign-in code from email, allowed once: entered once, never saved, never reused.
		await reachCodeStep("session-a");
		const allowOnce = agentCode("session-a", "code-ask");
		const askCard = await until(() => signIn.state().cards.find((item) => item.sessionId === "session-a" && item.kind === "code"), "the code permission card");
		assert.equal(askCard.code?.phase, "ask");
		assert.equal(askCard.code?.canAlways, true);
		assert.equal(dumpOf(askCard).includes(SECRET), false);
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "no_permission" }, "nothing is entered before the owner allowed it");
		assert.equal(codePosts(), 0);
		await sleep(400);
		await signIn.answer({ id: askCard.id, action: "code-allow" });
		assert.deepEqual(await allowOnce, { outcome: "code_allowed" });
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE }), { outcome: "signed_in" });
		assert.equal(codePosts(), 1);
		assert.match(contentsOf("session-a").getURL(), /\/home$/);
		assert.equal(store.codeEmailAllowed(other.base, "project-alpha"), false, "allow once leaves nothing behind");
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "no_permission" }, "a second use of one permission");
		assert.equal(codePosts(), 1);
		assert.equal(readFileSync(loginsFile, "utf8").includes(CODE), false, "a one-time code is never saved");
		assert.equal(dumpOf(published).includes(CODE), false, "no state ever carried the code");
		const kinds = signIn.state().notices.filter((item) => item.sessionId === "session-a").map((item) => item.kind);
		assert.ok(kinds.includes("details_sent") && kinds.includes("code_entered"), "the chat gets a line for each step");
		pass("code from email, allow once");

		// 8. Always allow for this site: remembered for this exact site and project, then no card at all.
		await reachCodeStep("session-a");
		const always = agentCode("session-a", "code-ask");
		const alwaysCard = await until(() => signIn.state().cards.find((item) => item.sessionId === "session-a" && item.kind === "code"), "the card for always");
		await sleep(400);
		await signIn.answer({ id: alwaysCard.id, action: "code-allow", always: true });
		assert.deepEqual(await always, { outcome: "code_allowed" });
		assert.equal(store.codeEmailAllowed(other.base, "project-alpha"), true);
		assert.equal(store.codeEmailAllowed(other.base, "project-beta"), false, "another project is not allowed");
		assert.equal(store.codeEmailAllowed(main.base, "project-alpha"), false, "another site is not allowed");
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE }), { outcome: "signed_in" });
		await reachCodeStep("session-a");
		assert.deepEqual(await agentCode("session-a", "code-ask"), { outcome: "code_allowed" }, "no card the next time");
		assert.equal(card("session-a"), undefined, "no card was shown");
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE }), { outcome: "signed_in" });
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "no_permission" }, "still one use per ask");
		store.removeCodeEmail(other.base, "project-alpha");
		pass("code from email, always");

		// 9. Deny: nothing is entered.
		await reachCodeStep("session-a");
		const deny = agentCode("session-a", "code-ask");
		const denyCard = await until(() => signIn.state().cards.find((item) => item.sessionId === "session-a" && item.kind === "code"), "the card to deny");
		await sleep(400);
		await signIn.answer({ id: denyCard.id, action: "decline" });
		assert.deepEqual(await deny, { outcome: "declined" });
		const before = codePosts();
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "no_permission" });
		assert.equal(codePosts(), before);
		pass("code from email, deny");

		// 10. No email access: the owner types the code on the same card.
		await reachCodeStep("session-a");
		const noEmail = agentCode("session-a", "code-ask", { noEmail: true });
		const selfCard = await until(() => signIn.state().cards.find((item) => item.sessionId === "session-a" && item.kind === "code"), "the card to type on");
		assert.equal(selfCard.code?.phase, "self");
		assert.equal(selfCard.code?.fallback, "no_email");
		await sleep(400);
		await signIn.answer({ id: selfCard.id, action: "code", code: CODE });
		assert.deepEqual(await noEmail, { outcome: "signed_in" });
		pass("code from email, no email access");

		// 11. The agent finds no code: the card falls back to the field.
		await reachCodeStep("session-a");
		const found = agentCode("session-a", "code-ask");
		await ownerAnswers("session-a", (id) => ({ id, action: "code-allow" }));
		assert.deepEqual(await found, { outcome: "code_allowed" });
		const notFound = agentCode("session-a", "code-enter", { notFound: true });
		const fallbackCard = await until(() => {
			const open = signIn.state().cards.find((item) => item.sessionId === "session-a" && item.kind === "code");
			return open?.code?.phase === "self" ? open : undefined;
		}, "the fallback field");
		assert.equal(fallbackCard.code?.fallback, "no_code");
		await sleep(2_500); // the agent's command polls again meanwhile: the card and the permission stay
		await signIn.answer({ id: fallbackCard.id, action: "code", code: CODE });
		assert.deepEqual(await notFound, { outcome: "signed_in" });
		pass("code from email, no code found");

		// 12. A wrong code uses up the permission, and a code is never reused.
		await reachCodeStep("session-a");
		const wrongAsk = agentCode("session-a", "code-ask");
		await ownerAnswers("session-a", (id) => ({ id, action: "code-allow" }));
		await wrongAsk;
		const wrongBefore = codePosts();
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: "000000" }), { outcome: "wrong_code" });
		assert.equal(codePosts(), wrongBefore + 1);
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "no_permission" });
		assert.equal(codePosts(), wrongBefore + 1, "the second try was not posted");
		pass("code from email, wrong code");

		// 13. An expired permission (more than ten minutes) enters nothing.
		await reachCodeStep("session-a");
		const expiring = agentCode("session-a", "code-ask");
		await ownerAnswers("session-a", (id) => ({ id, action: "code-allow" }));
		await expiring;
		clockSkew += 11 * 60_000;
		const expiredBefore = codePosts();
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "expired" });
		assert.equal(codePosts(), expiredBefore);
		pass("code from email, expired");

		// 14. A navigation while the card is open, or after allowing, takes the permission away.
		await reachCodeStep("session-a");
		const asking = agentCode("session-a", "code-ask");
		await until(() => signIn.state().cards.find((item) => item.sessionId === "session-a" && item.kind === "code"), "the card before the navigation");
		await open("session-a", `${other.base}/login`);
		assert.notEqual((await asking).outcome, "code_allowed");
		assert.equal(card("session-a"), undefined, "the card is gone");
		await reachCodeStep("session-a");
		const allowedThenMoved = agentCode("session-a", "code-ask");
		await ownerAnswers("session-a", (id) => ({ id, action: "code-allow" }));
		await allowedThenMoved;
		await open("session-a", `${other.base}/login`);
		const movedBefore = codePosts();
		assert.deepEqual(await agentCode("session-a", "code-enter", { code: CODE, waitMs: 50 }), { outcome: "no_permission" });
		assert.equal(codePosts(), movedBefore);
		pass("code from email, navigation");

		// 8. A navigation while the card is open cancels the request.
		await logout("session-a", other.base);
		const navigated = agentSignIn("session-a");
		await until(() => card("session-a"), "a card before the navigation");
		await open("session-a", `${other.base}/code`);
		const navResult = await navigated;
		assert.equal(navResult.outcome, "needs_browser");
		assert.equal(card("session-a"), undefined, "the card is gone");
		assert.equal(await tabSealed("session-a"), false, "an unfilled tab is readable again");
		pass("navigation during the card");

		// 9. A login form in a frame of another origin is never filled.
		await open("session-a", `${main.base}/frame-other`);
		const postsBefore = other.posts.length;
		const frameResult = await agentSignIn("session-a");
		assert.equal(frameResult.outcome, "needs_browser");
		assert.equal(other.posts.length, postsBefore, "nothing was posted to the other origin");
		assert.equal(card("session-a"), undefined);
		pass("frame of another origin");

		// 10. A login form in a frame of the same origin is filled.
		await contentsOf("session-a").session.clearStorageData();
		await open("session-a", `${main.base}/frame-same`);
		const sameFrame = agentSignIn("session-a");
		await ownerAnswers("session-a", (id) => ({ id, action: "submit", account: ACCOUNT, password: SECRET, save: false, auto: false }));
		assert.deepEqual(await sameFrame, { outcome: "signed_in" });
		pass("frame of the same origin");

		// 11. The panel opens for the owner from the card, and only a card does that.
		// No saved login may sign in by itself here, or there would be no card to answer.
		for (const login of store.list()) store.update({ id: login.id, removeAutoProjectIds: login.autoProjects.map((project) => project.id) });
		await logout("session-a", main.base);
		await contentsOf("session-a").session.clearStorageData();
		const opening = agentSignIn("session-a");
		await ownerAnswers("session-a", (id) => ({ id, action: "open-browser" }));
		assert.deepEqual(opened, ["session-a"]);
		await ownerAnswers("session-a", (id) => ({ id, action: "decline" }));
		await opening;
		pass("owner opens the Browser panel");

		// Nothing in what an agent got back, or in any state, ever held a secret.
		assert.equal(dumpOf(published).includes(SECRET) || dumpOf(published).includes(CODE), false);
		const leftovers = readdirSync(workRoot).filter((name) => name.endsWith(".json"));
		for (const name of leftovers) {
			const content = readFileSync(path.join(workRoot, name), "utf8");
			assert.equal(content.includes(SECRET), false, `${name} holds the password in the clear`);
		}

		process.stdout.write("browser sign-in integration passed\n");
	} finally {
		host.destroyAll();
		signIn.dispose();
		void host.dispose().catch(() => undefined);
		window.destroy();
		main.close();
		other.close();
	}
}

function reportIntegrationResult(code: number): void {
	// The outer runner ends the process tree once it reads this line.
	process.stdout.write(`AO_BROWSER_SIGNIN_RESULT:${code}\n`);
}

mkdirSync(workRoot, { recursive: true });
void run().then(
	() => reportIntegrationResult(0),
	(error) => {
		console.error(error);
		reportIntegrationResult(1);
	},
);
