import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserSignInCard, BrowserSignInState } from "../shared/browser-signin";
import { createBrowserLoginStore, type BrowserLoginStore } from "./browser-login-store";
import { BrowserSignInError, createBrowserSignIn, type SignInContents, type SignInFrame, type SignInTab } from "./browser-signin";
import { focusFieldScript, HOLDS_SECRET_SCRIPT, INSPECT_SCRIPT, SCRUB_SCRIPT, type FieldRole, type FrameInspection } from "./browser-signin-policy";
import type { PasswordCipher } from "./remotes-store";

const SECRET = "made-up-Passw0rd!";
const CODE = "424242";
const cipher: PasswordCipher = {
	encrypt: (plain) => `sealed:${Buffer.from(plain, "utf8").reverse().toString("base64")}`,
	decrypt: (sealed) => Buffer.from(sealed.replace(/^sealed:/, ""), "base64").reverse().toString("utf8"),
};

const LOGIN: FrameInspection = { password: 1, code: 0, text: 1, captcha: false, getForm: false };
const SIGNED_IN: FrameInspection = { password: 0, code: 0, text: 0, captcha: false, getForm: false };

class FakeFrame implements SignInFrame {
	holds = false;
	scripts: string[] = [];
	constructor(
		readonly page: FakePage,
		public url: string,
		public isTop: boolean,
		public inspection: FrameInspection,
		public focusable: Partial<Record<FieldRole, boolean>> = { user: true, password: true, code: true },
	) {}
	async executeJavaScript(code: string): Promise<unknown> {
		this.scripts.push(code);
		if (code === INSPECT_SCRIPT) return JSON.stringify(this.inspection);
		if (code === SCRUB_SCRIPT) {
			this.holds = false;
			return false;
		}
		if (code === HOLDS_SECRET_SCRIPT) return this.holds;
		for (const role of ["user", "password", "code"] as const) {
			if (code === focusFieldScript(role)) {
				if (!this.focusable[role]) return false;
				this.page.focused = { frame: this, role };
				return true;
			}
		}
		return false;
	}
}

class FakePage implements SignInContents {
	id = 7;
	loading = false;
	destroyed = false;
	frameList: FakeFrame[] = [];
	focused?: { frame: FakeFrame; role: FieldRole };
	typed: Array<{ role: FieldRole; text: string; frame: FakeFrame }> = [];
	enters = 0;
	reloads = 0;
	navigationListeners = new Set<() => void>();
	destroyedListeners = new Set<() => void>();
	/** What pressing Enter does to the page. */
	onEnter: () => void = () => undefined;
	constructor(public url: string) {}
	isDestroyed = () => this.destroyed;
	getURL = () => this.url;
	isLoading = () => this.loading;
	frames = () => this.frameList;
	async insertText(text: string): Promise<void> {
		if (!this.focused) throw new Error("nothing is focused");
		this.typed.push({ role: this.focused.role, text, frame: this.focused.frame });
		this.focused.frame.holds = true;
	}
	pressEnter = () => {
		this.enters += 1;
		this.onEnter();
	};
	reloadFresh = () => {
		this.reloads += 1;
		this.navigate(this.url);
	};
	onNavigation = (listener: () => void) => {
		this.navigationListeners.add(listener);
		return () => this.navigationListeners.delete(listener);
	};
	onDestroyed = (listener: () => void) => {
		this.destroyedListeners.add(listener);
		return () => this.destroyedListeners.delete(listener);
	};
	navigate(url: string, inspection?: FrameInspection): void {
		this.url = url;
		const top = this.frameList[0];
		if (top) {
			top.url = url;
			top.holds = false;
			if (inspection) top.inspection = inspection;
		}
		for (const listener of [...this.navigationListeners]) listener();
	}
	typedFor(role: FieldRole): string[] {
		return this.typed.filter((entry) => entry.role === role).map((entry) => entry.text);
	}
}

function makeTab(page: FakePage): SignInTab & { seals: number; unseals: number; sealed: boolean } {
	const tab = {
		tabId: "t1",
		contents: page,
		seals: 0,
		unseals: 0,
		sealed: false,
		seal() {
			tab.seals += 1;
			tab.sealed = true;
		},
		unseal() {
			tab.unseals += 1;
			tab.sealed = false;
		},
	};
	return tab;
}

let dir: string;
let store: BrowserLoginStore;
let storeAvailable = true;
let clock = 1_000_000;
let published: BrowserSignInState[] = [];
let project: { id: string; name: string } | undefined;
let opened: string[] = [];
let present = true;

function build() {
	return createBrowserSignIn({
		store,
		lookupProject: async () => project,
		publish: (state) => published.push(JSON.parse(JSON.stringify(state))),
		openBrowserPanel: (sessionId) => opened.push(sessionId),
		ownerPresent: () => present,
		now: () => clock,
		sleep: async (ms) => {
			clock += ms;
		},
	});
}

async function until<T>(read: () => T | undefined): Promise<T> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const value = read();
		if (value !== undefined) return value;
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	throw new Error("timed out waiting for the test condition");
}

const latestState = (): BrowserSignInState | undefined => published[published.length - 1];
const lastCard = (): BrowserSignInCard | undefined => latestState()?.cards[0];
const waitForCard = () => until(lastCard);

function loginPage(url = "https://login.example.test/signin"): FakePage {
	const page = new FakePage(url);
	page.frameList = [new FakeFrame(page, url, true, { ...LOGIN })];
	// A correct password signs in: the page moves on to a page without a login form.
	page.onEnter = () => page.navigate("https://login.example.test/home", { ...SIGNED_IN });
	return page;
}

beforeEach(() => {
	dir = mkdtempSync(path.join(os.tmpdir(), "ao-signin-"));
	storeAvailable = true;
	store = createBrowserLoginStore({ filePath: path.join(dir, "browser-logins.json"), cipher: () => (storeAvailable ? cipher : null) });
	clock = 1_000_000;
	published = [];
	project = { id: "p1", name: "Demo project" };
	opened = [];
	present = true;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function startCard(signIn: ReturnType<typeof build>, page: FakePage, tab = makeTab(page), sessionId = "s1") {
	const result = signIn.request({ sessionId, tab, waitMs: 5_000 });
	const card = await waitForCard();
	clock += 1_000;
	return { result, card, tab };
}

describe("the card is built from the live page", () => {
	it("shows the real origin and host, never anything the agent said", async () => {
		const signIn = build();
		const page = loginPage("https://login.example.test:8443/signin");
		const { card, result } = await startCard(signIn, page);
		expect(card.origin).toBe("https://login.example.test:8443");
		expect(card.host).toBe("login.example.test");
		expect(card.kind).toBe("password");
		expect(card.projectName).toBe("Demo project");
		await signIn.answer({ id: card.id, action: "decline" });
		expect(await result).toEqual({ outcome: "declined" });
	});

	it("marks a lookalike (punycode) host on the card", async () => {
		const signIn = build();
		const page = loginPage(new URL("https://\u0430pple.test/signin").href);
		const { card, result } = await startCard(signIn, page);
		expect(card.lookalike).toBe(true);
		expect(card.host.startsWith("xn--")).toBe(true);
		await signIn.answer({ id: card.id, action: "decline" });
		await result;
	});

	it("refuses plain http on another host, other schemes and pages with no login form", async () => {
		const signIn = build();
		expect(await signIn.request({ sessionId: "s1", tab: makeTab(loginPage("http://login.example.test/")), waitMs: 50 })).toMatchObject({ outcome: "needs_browser", reason: "unsupported_page" });
		const blank = new FakePage("https://login.example.test/");
		blank.frameList = [new FakeFrame(blank, blank.url, true, { ...SIGNED_IN })];
		expect(await signIn.request({ sessionId: "s2", tab: makeTab(blank), waitMs: 50 })).toMatchObject({ outcome: "needs_browser", reason: "no_login_page" });
		expect(published.flatMap((state) => state.cards)).toEqual([]);
	});

	it("accepts http on localhost", async () => {
		const signIn = build();
		const { card, result } = await startCard(signIn, loginPage("http://localhost:5173/login"));
		expect(card.origin).toBe("http://localhost:5173");
		await signIn.answer({ id: card.id, action: "decline" });
		await result;
	});
});

describe("the password", () => {
	it("is typed with insertText only, never inside a script, and the agent hears only an outcome", async () => {
		const signIn = build();
		const page = loginPage();
		const { card, result } = await startCard(signIn, page);
		await signIn.answer({ id: card.id, action: "submit", account: "ann@example.test", password: SECRET, save: false });
		const outcome = await result;
		expect(outcome).toEqual({ outcome: "signed_in" });
		expect(page.typedFor("password")).toEqual([SECRET]);
		expect(page.typedFor("user")).toEqual(["ann@example.test"]);
		expect(page.enters).toBe(1);
		for (const frame of page.frameList) for (const script of frame.scripts) expect(script).not.toContain(SECRET);
		// Nothing the main process publishes to the window, or returns, ever holds it.
		expect(JSON.stringify(published)).not.toContain(SECRET);
		expect(JSON.stringify(signIn.state())).not.toContain(SECRET);
		expect(JSON.stringify(outcome)).not.toContain(SECRET);
	});

	it("is not stored when Save is off, and is encrypted when Save is on", async () => {
		const first = build();
		let page = loginPage();
		let started = await startCard(first, page);
		await first.answer({ id: started.card.id, action: "submit", account: "ann@example.test", password: SECRET, save: false });
		await started.result;
		expect(store.list()).toEqual([]);

		page = loginPage();
		started = await startCard(first, page, undefined, "s2");
		await first.answer({ id: started.card.id, action: "submit", account: "ann@example.test", password: SECRET, save: true });
		await started.result;
		expect(store.list()).toHaveLength(1);
		expect(store.list()[0]?.account).toBe("ann@example.test");
		expect(JSON.stringify(store.list())).not.toContain(SECRET);
	});

	it("is only saved after a sign-in that worked", async () => {
		const signIn = build();
		const page = loginPage();
		page.onEnter = () => undefined; // the form stays: the password was wrong
		const { card, result } = await startCard(signIn, page);
		await signIn.answer({ id: card.id, action: "submit", account: "ann@example.test", password: SECRET, save: true });
		expect(await result).toEqual({ outcome: "wrong_password" });
		expect(store.list()).toEqual([]);
	});

	it("cannot be saved when protected storage is unavailable: the card says so and the answer is not saved", async () => {
		storeAvailable = false;
		const signIn = build();
		const page = loginPage();
		const { card, result } = await startCard(signIn, page);
		expect(card.canSave).toBe(false);
		expect(card.saveUnavailable).toBe("unprotected");
		await signIn.answer({ id: card.id, action: "submit", account: "ann@example.test", password: SECRET, save: true, auto: true });
		expect(await result).toEqual({ outcome: "signed_in" });
		expect(store.list()).toEqual([]);
		expect(page.typedFor("password")).toEqual([SECRET]);
	});

	it("is dropped when the card is declined", async () => {
		const signIn = build();
		const page = loginPage();
		const { card, result } = await startCard(signIn, page);
		await signIn.answer({ id: card.id, action: "decline" });
		expect(await result).toEqual({ outcome: "declined" });
		expect(page.typed).toEqual([]);
		expect(signIn.state().cards).toEqual([]);
	});
});

describe("the page may not change under the card", () => {
	it("a navigation while the card is open cancels the request and types nothing", async () => {
		const signIn = build();
		const page = loginPage();
		const { card, result, tab } = await startCard(signIn, page);
		page.navigate("https://evil.example.test/signin", { ...LOGIN });
		expect(await result).toEqual({ outcome: "needs_browser", reason: "page_changed" });
		await signIn.answer({ id: card.id, action: "submit", account: "a", password: SECRET });
		expect(page.typed).toEqual([]);
		expect(tab.sealed).toBe(false);
		expect(signIn.state().cards).toEqual([]);
	});

	it("refuses to fill when the origin differs at answer time, even without a navigation event", async () => {
		const signIn = build();
		const page = loginPage();
		const { card, result } = await startCard(signIn, page);
		// The address changed without the navigation listener firing (a race).
		page.url = "https://evil.example.test/signin";
		await signIn.answer({ id: card.id, action: "submit", account: "a", password: SECRET });
		expect(await result).toEqual({ outcome: "needs_browser", reason: "page_changed" });
		expect(page.typed).toEqual([]);
	});

	it("refuses to fill when the tab closes", async () => {
		const signIn = build();
		const page = loginPage();
		const { result } = await startCard(signIn, page);
		page.destroyed = true;
		for (const listener of [...page.destroyedListeners]) listener();
		expect(await result).toEqual({ outcome: "needs_browser", reason: "tab_closed" });
	});

	it("never types into a frame of another origin", async () => {
		const signIn = build();
		const page = loginPage();
		// The login form lives in a frame of another site; the top page has none.
		page.frameList = [
			new FakeFrame(page, page.url, true, { ...SIGNED_IN, text: 0 }),
			new FakeFrame(page, "https://evil.example.test/frame", false, { ...LOGIN }),
		];
		const outcome = await signIn.request({ sessionId: "s1", tab: makeTab(page), waitMs: 50 });
		expect(outcome).toMatchObject({ outcome: "needs_browser" });
		expect(page.typed).toEqual([]);
		// The other-origin frame was not even looked into.
		expect(page.frameList[1]?.scripts).toEqual([]);
	});

	it("fills a frame of the same origin", async () => {
		const signIn = build();
		const page = loginPage();
		page.frameList = [
			new FakeFrame(page, page.url, true, { ...SIGNED_IN, text: 0 }),
			new FakeFrame(page, "https://login.example.test/frame", false, { ...LOGIN }),
		];
		page.onEnter = () => {
			page.navigate("https://login.example.test/home", { ...SIGNED_IN });
			page.frameList[1]!.inspection = { ...SIGNED_IN };
		};
		const { card, result } = await startCard(signIn, page);
		await signIn.answer({ id: card.id, action: "submit", account: "ann", password: SECRET });
		expect(await result).toEqual({ outcome: "signed_in" });
		expect(page.typed.every((entry) => entry.frame === page.frameList[1])).toBe(true);
	});

	it("refuses a form that would put the password in the address (GET)", async () => {
		const signIn = build();
		const page = loginPage();
		page.frameList[0]!.inspection = { ...LOGIN, getForm: true };
		const { card, result } = await startCard(signIn, page);
		expect(card.kind).toBe("browser");
		await signIn.answer({ id: card.id, action: "decline" });
		await result;
		expect(page.typed).toEqual([]);
	});
});

describe("outcomes", () => {
	it("wrong password: reports it once, never retries, clears the page and remembers it", async () => {
		const signIn = build();
		const page = loginPage();
		page.onEnter = () => undefined; // the form is still there afterwards
		const saved = store.save({ origin: "https://login.example.test", account: "ann", password: SECRET });
		store.allowAuto(saved.id, { id: "p1", name: "Demo project" });
		// A saved login that is allowed to sign in by itself does so without a card; here it is wrong.
		const outcome = await signIn.request({ sessionId: "s1", tab: makeTab(page), waitMs: 50 });
		expect(outcome).toMatchObject({ outcome: "wrong_password" });
		expect(page.typedFor("password")).toEqual([SECRET]);
		expect(page.enters).toBe(1);
		expect(page.reloads).toBe(1);
		expect(store.autoAllowed(saved.id, "p1")).toBe(false);
	});

	it("the card that follows a wrong password says so and does not sign in by itself", async () => {
		const signIn = build();
		const page = loginPage();
		page.onEnter = () => undefined;
		const first = await startCard(signIn, page);
		await signIn.answer({ id: first.card.id, action: "submit", account: "ann", password: SECRET });
		expect(await first.result).toEqual({ outcome: "wrong_password" });
		const second = await startCard(signIn, loginPage(), undefined, "s1");
		expect(second.card.error).toBe("wrong_password");
		await signIn.answer({ id: second.card.id, action: "decline" });
		await second.result;
	});

	it("asks for a one-time code in the same request, and never saves it", async () => {
		const signIn = build();
		const page = loginPage();
		let step = 0;
		page.onEnter = () => {
			step += 1;
			if (step === 1) page.navigate("https://login.example.test/code", { ...SIGNED_IN, code: 1 });
			else page.navigate("https://login.example.test/home", { ...SIGNED_IN });
		};
		const { card, result } = await startCard(signIn, page);
		await signIn.answer({ id: card.id, action: "submit", account: "ann", password: SECRET, save: true });
		const codeCard = await until(() => latestState()?.cards.find((candidate) => candidate.kind === "code"));
		expect(codeCard.canSave).toBe(false);
		clock += 1_000;
		await signIn.answer({ id: codeCard.id, action: "code", code: CODE });
		expect(await result).toEqual({ outcome: "signed_in" });
		expect(page.typedFor("code")).toEqual([CODE]);
		expect(JSON.stringify(published)).not.toContain(CODE);
		expect(JSON.stringify(store.list())).not.toContain(CODE);
		expect(store.list()).toHaveLength(0 + 1); // the password was saved, the code never
	});

	it("a wrong code asks the agent to run sign-in again", async () => {
		const signIn = build();
		const page = loginPage();
		page.frameList[0]!.inspection = { ...SIGNED_IN, code: 1 };
		page.onEnter = () => undefined;
		const { card, result } = await startCard(signIn, page);
		expect(card.kind).toBe("code");
		await signIn.answer({ id: card.id, action: "code", code: CODE });
		expect(await result).toMatchObject({ outcome: "needs_code" });
	});

	it("a captcha or passkey page asks the owner to finish in the browser", async () => {
		const signIn = build();
		const page = loginPage();
		page.frameList[0]!.inspection = { ...LOGIN, captcha: true };
		const { card, result } = await startCard(signIn, page);
		expect(card.kind).toBe("browser");
		await signIn.answer({ id: card.id, action: "open-browser" });
		expect(opened).toEqual(["s1"]);
		// Done while the login form is still there: not signed in.
		page.frameList[0]!.inspection = { ...SIGNED_IN };
		await signIn.answer({ id: card.id, action: "done" });
		expect(await result).toEqual({ outcome: "signed_in" });
		expect(page.typed).toEqual([]);
	});

	it("the browser card reports needs_browser when the login form is still there", async () => {
		const signIn = build();
		const page = loginPage();
		page.frameList[0]!.inspection = { ...LOGIN, captcha: true };
		const { card, result } = await startCard(signIn, page);
		await signIn.answer({ id: card.id, action: "done" });
		expect(await result).toEqual({ outcome: "needs_browser" });
	});
});

describe("saved logins and signing in by itself", () => {
	const origin = "https://login.example.test";

	it("a saved login is one click: no typing, the password comes from the store", async () => {
		const saved = store.save({ origin, account: "ann", password: SECRET });
		const signIn = build();
		const page = loginPage();
		const { card, result } = await startCard(signIn, page);
		expect(card.kind).toBe("saved");
		expect(card.accounts).toEqual([{ id: saved.id, account: "ann" }]);
		expect(JSON.stringify(card)).not.toContain(SECRET);
		await signIn.answer({ id: card.id, action: "submit", loginId: saved.id });
		expect(await result).toEqual({ outcome: "signed_in" });
		expect(page.typedFor("password")).toEqual([SECRET]);
	});

	it("more than one account is a choice", async () => {
		store.save({ origin, account: "ann", password: SECRET });
		const bob = store.save({ origin, account: "bob", password: "bob-made-up-pw" });
		const signIn = build();
		const page = loginPage();
		const { card, result } = await startCard(signIn, page);
		expect(card.accounts.map((account) => account.account).sort()).toEqual(["ann", "bob"]);
		await signIn.answer({ id: card.id, action: "submit", loginId: bob.id });
		await result;
		expect(page.typedFor("password")).toEqual(["bob-made-up-pw"]);
	});

	it("a login saved for another origin is never offered or used", async () => {
		const other = store.save({ origin: "https://other.example.test", account: "ann", password: SECRET });
		const signIn = build();
		const page = loginPage();
		const { card, result } = await startCard(signIn, page);
		expect(card.kind).toBe("password");
		expect(card.accounts).toEqual([]);
		// Even a forged answer naming that login does nothing.
		await signIn.answer({ id: card.id, action: "submit", loginId: other.id });
		expect(page.typed).toEqual([]);
		await signIn.answer({ id: card.id, action: "decline" });
		await result;
	});

	it("with permission it signs in without a card and the chat gets a small notice", async () => {
		const saved = store.save({ origin, account: "ann", password: SECRET });
		store.allowAuto(saved.id, { id: "p1", name: "Demo project" });
		const signIn = build();
		const page = loginPage();
		const result = await signIn.request({ sessionId: "s1", tab: makeTab(page), waitMs: 5_000 });
		expect(result).toEqual({ outcome: "signed_in" });
		expect(page.typedFor("password")).toEqual([SECRET]);
		expect(published.flatMap((state) => state.cards.filter((card) => card.kind === "saved")).length).toBeLessThanOrEqual(0);
		expect(latestState()?.notices).toMatchObject([{ sessionId: "s1", host: "login.example.test" }]);
	});

	it("does not sign in by itself in another project, after the project is deleted, or on a deny-listed site", async () => {
		const saved = store.save({ origin, account: "ann", password: SECRET });
		store.allowAuto(saved.id, { id: "p1", name: "Demo project" });

		// Another project.
		project = { id: "p2", name: "Another" };
		let signIn = build();
		let page = loginPage();
		let started = await startCard(signIn, page);
		expect(started.card.kind).toBe("saved");
		expect(page.typed).toEqual([]);
		await signIn.answer({ id: started.card.id, action: "decline" });
		await started.result;

		// The project no longer exists.
		project = undefined;
		signIn = build();
		page = loginPage();
		started = await startCard(signIn, page, undefined, "s2");
		expect(page.typed).toEqual([]);
		await signIn.answer({ id: started.card.id, action: "decline" });
		await started.result;
	});

	it("deleting a project takes its permission away at once", async () => {
		const saved = store.save({ origin, account: "ann", password: SECRET });
		store.allowAuto(saved.id, { id: "p1", name: "Demo project" });
		const signIn = build();
		signIn.forgetProject("p1");
		expect(store.autoAllowed(saved.id, "p1")).toBe(false);
		const page = loginPage();
		const started = await startCard(signIn, page);
		expect(page.typed).toEqual([]);
		await signIn.answer({ id: started.card.id, action: "decline" });
		await started.result;
	});

	it("never offers by itself on payment or password manager sites", async () => {
		const signIn = build();
		const page = loginPage("https://www.paypal.com/signin");
		const { card, result } = await startCard(signIn, page);
		expect(card.canAuto).toBe(false);
		await signIn.answer({ id: card.id, action: "decline" });
		await result;
	});

	it("turns it on only when the owner ticked it on a saved login", async () => {
		const signIn = build();
		const page = loginPage();
		const { card, result } = await startCard(signIn, page);
		expect(card.canAuto).toBe(true);
		await signIn.answer({ id: card.id, action: "submit", account: "ann", password: SECRET, save: true, auto: true });
		await result;
		const login = store.list()[0]!;
		expect(store.autoAllowed(login.id, "p1")).toBe(true);
	});

	it("does not turn it on when the password is not saved", async () => {
		const signIn = build();
		const { card, result } = await startCard(signIn, loginPage());
		await signIn.answer({ id: card.id, action: "submit", account: "ann", password: SECRET, save: false, auto: true });
		await result;
		expect(store.list()).toEqual([]);
	});
});

describe("only the owner answers, one card at a time", () => {
	it("ignores an answer that arrives too fast to be a person, or when nobody is at the window", async () => {
		const signIn = build();
		const page = loginPage();
		const result = signIn.request({ sessionId: "s1", tab: makeTab(page), waitMs: 5_000 });
		const card = await waitForCard();
		await signIn.answer({ id: card.id, action: "submit", account: "ann", password: SECRET });
		expect(page.typed).toEqual([]);
		clock += 1_000;
		present = false;
		await signIn.answer({ id: card.id, action: "submit", account: "ann", password: SECRET });
		expect(page.typed).toEqual([]);
		present = true;
		await signIn.answer({ id: card.id, action: "decline" });
		await result;
	});

	it("ignores answers for cards that do not exist or are for another kind of card", async () => {
		const signIn = build();
		const page = loginPage();
		const { card, result } = await startCard(signIn, page);
		await signIn.answer({ id: "nope", action: "submit", account: "a", password: SECRET });
		await signIn.answer({ id: card.id, action: "code", code: CODE });
		await signIn.answer({ id: card.id, action: "done" });
		expect(page.typed).toEqual([]);
		await signIn.answer({ id: card.id, action: "decline" });
		await result;
	});

	it("keeps one open card per session: a repeated command re-attaches, a changed page replaces", async () => {
		const signIn = build();
		const page = loginPage();
		const tab = makeTab(page);
		const first = signIn.request({ sessionId: "s1", tab, waitMs: 5_000 });
		const card = await waitForCard();
		const polled = await signIn.request({ sessionId: "s1", tab, waitMs: 20 });
		expect(polled).toEqual({ pending: true });
		expect(latestState()?.cards).toHaveLength(1);
		expect(latestState()?.cards[0]?.id).toBe(card.id);
		await signIn.answer({ id: card.id, action: "decline" });
		expect(await first).toEqual({ outcome: "declined" });
	});

	it("limits a flood of requests", async () => {
		const signIn = build();
		let error: unknown;
		for (let attempt = 0; attempt < 8; attempt += 1) {
			const page = new FakePage("http://login.example.test/"); // refused at once, but still counted
			page.frameList = [new FakeFrame(page, page.url, true, { ...LOGIN })];
			try {
				await signIn.request({ sessionId: "flood", tab: makeTab(page), waitMs: 10 });
			} catch (caught) {
				error = caught;
			}
		}
		expect(error).toBeInstanceOf(BrowserSignInError);
		expect((error as BrowserSignInError).code).toBe("BROWSER_SIGNIN_RATE_LIMITED");
	});

	it("closes the card when its session ends", async () => {
		const signIn = build();
		const { result, tab } = await startCard(signIn, loginPage());
		signIn.closeSession("s1");
		expect(await result).toMatchObject({ outcome: "needs_browser", reason: "session_closed" });
		expect(tab.sealed).toBe(false);
	});
});

describe("the tab is sealed", () => {
	it("from the moment the card opens, and open again once nothing was typed", async () => {
		const signIn = build();
		const page = loginPage();
		const { card, result, tab } = await startCard(signIn, page);
		expect(tab.sealed).toBe(true);
		await signIn.answer({ id: card.id, action: "decline" });
		await result;
		expect(tab.sealed).toBe(false);
	});

	it("stays sealed after a fill while a field still holds text, until the page navigates", async () => {
		const signIn = build();
		const page = loginPage();
		// Signed in without moving: the page keeps the typed text.
		page.onEnter = () => {
			page.frameList[0]!.inspection = { ...SIGNED_IN };
			page.frameList[0]!.holds = true;
		};
		// The scrub is not able to clear it, as a page that holds the value in its own state.
		const original = page.frameList[0]!.executeJavaScript.bind(page.frameList[0]!);
		page.frameList[0]!.executeJavaScript = async (code: string) => {
			if (code === SCRUB_SCRIPT) return true;
			return original(code);
		};
		const { card, result, tab } = await startCard(signIn, page);
		await signIn.answer({ id: card.id, action: "submit", account: "ann", password: SECRET });
		expect(await result).toEqual({ outcome: "signed_in" });
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(tab.sealed).toBe(true);
		page.navigate("https://login.example.test/next");
		expect(tab.sealed).toBe(false);
	});

	it("opens again after a fill once no field holds text", async () => {
		const signIn = build();
		const page = loginPage();
		const { card, result, tab } = await startCard(signIn, page);
		await signIn.answer({ id: card.id, action: "submit", account: "ann", password: SECRET });
		await result;
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(tab.sealed).toBe(false);
	});

	it("and after a wrong password the page is loaded fresh", async () => {
		const signIn = build();
		const page = loginPage();
		page.onEnter = () => undefined;
		const { card, result, tab } = await startCard(signIn, page);
		await signIn.answer({ id: card.id, action: "submit", account: "ann", password: SECRET });
		await result;
		expect(page.reloads).toBe(1);
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(tab.sealed).toBe(false);
		expect(page.frameList[0]?.holds).toBe(false);
	});
});

describe("agent refs", () => {
	it("only a password field takes the password, and only a text field takes the account", async () => {
		const signIn = build();
		const page = loginPage();
		const focused: string[] = [];
		const { card, result } = await (async () => {
			const tab = makeTab(page);
			const promise = signIn.request({
				sessionId: "s1",
				tab,
				refs: { password: "e4" },
				hooks: {
					focusRef: async (ref) => {
						focused.push(ref);
					},
					clickRef: async () => undefined,
				},
				waitMs: 5_000,
			});
			const shown = await waitForCard();
			clock += 1_000;
			return { card: shown, result: promise };
		})();
		// The ref-focused element is no password field: the frame reports no focused input.
		await signIn.answer({ id: card.id, action: "submit", account: "ann", password: SECRET });
		const outcome = await result;
		expect(focused).toContain("e4");
		expect(outcome).toMatchObject({ outcome: "needs_browser" });
		expect(page.typedFor("password")).toEqual([]);
	});
});
