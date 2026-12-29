import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserSignInAnswer, BrowserSignInCard, BrowserSignInState } from "../shared/browser-signin";
import { createBrowserLoginStore, type BrowserLoginStore } from "./browser-login-store";
import { createBrowserSignIn, type SignInContents, type SignInFrame, type SignInTab } from "./browser-signin";
import { HOLDS_SECRET_SCRIPT, INSPECT_SCRIPT, SCRUB_SCRIPT, type FrameInspection } from "./browser-signin-policy";
import { QR_REFRESH_SCRIPT, QR_SCAN_SCRIPT, type QrCandidate } from "./browser-signin-qr";
import { codeCandidate, scanAnswer } from "./browser-signin-qr-fixtures";
import { codeRouteFor, WHATSAPP_ORIGIN } from "./browser-signin-whatsapp";
import type { PasswordCipher } from "./remotes-store";

// The QR card, driven through the real coordinator with a made-up page: what the
// card shows, how it follows the page, when it ends, and what the agent hears.

const cipher: PasswordCipher = {
	encrypt: (plain) => `sealed:${Buffer.from(plain, "utf8").reverse().toString("base64")}`,
	decrypt: (sealed) => Buffer.from(sealed.replace(/^sealed:/, ""), "base64").reverse().toString("utf8"),
};
const NONE: FrameInspection = { password: 0, code: 0, text: 0, captcha: false, getForm: false };
const WITH_PASSWORD: FrameInspection = { password: 1, code: 0, text: 1, captcha: false, getForm: false };
const WA = codeRouteFor(WHATSAPP_ORIGIN)!.scripts;
const SITE = "https://bank.example.test";
const PHONE = "+31 6 12345678";

class QrFrame implements SignInFrame {
	scripts: string[] = [];
	candidates: QrCandidate[] = [];
	token?: string;
	inspection: FrameInspection = { ...NONE };
	refreshes = 0;
	holds = false;
	/** WhatsApp-like page: offers the phone route, shows a code after the number was sent. */
	offered = false;
	onPhonePage = false;
	codeShown = false;
	pairing: string | null = "ABCD1234";
	/** The page takes its picture away when the phone-number route is started, as WhatsApp does. */
	dropsCodeOnStart = false;
	/** Holds the answer of the phone-number field step until `release()` is called. */
	stall?: { promise: Promise<void>; release: () => void };
	pressed: string[] = [];
	/** The page went on in place (to the chats) after the code was typed on the phone: no login control is left. */
	wentOn = false;
	constructor(
		readonly page: QrPage,
		public url: string,
		public isTop: boolean,
	) {}
	async executeJavaScript(code: string): Promise<unknown> {
		this.scripts.push(code);
		if (code === INSPECT_SCRIPT) return JSON.stringify(this.inspection);
		if (code === QR_SCAN_SCRIPT) return scanAnswer(this.candidates, this.token);
		if (code === QR_REFRESH_SCRIPT) {
			this.refreshes += 1;
			return "pressed";
		}
		if (code === SCRUB_SCRIPT) {
			this.holds = false;
			return false;
		}
		if (code === HOLDS_SECRET_SCRIPT) return this.holds;
		if (code === WA.offered) return this.offered ? "yes" : "no";
		if (code === WA.start) {
			this.onPhonePage = true;
			if (this.dropsCodeOnStart) this.candidates = [];
			return "pressed";
		}
		if (code === WA.focusPhone) {
			if (this.stall) await this.stall.promise;
			if (!this.onPhonePage) return "none";
			this.page.focused = this;
			return "focused";
		}
		if (code === WA.next) {
			this.pressed.push("next");
			this.codeShown = true;
			return "pressed";
		}
		if (code === WA.readCode) return this.codeShown ? this.pairing : null;
		if (code === WA.loginScreen) return this.wentOn ? "no" : "yes";
		if (code === WA.back) {
			this.onPhonePage = false;
			this.codeShown = false;
			return "pressed";
		}
		return false;
	}
}

class QrPage implements SignInContents {
	id = 9;
	loading = false;
	destroyed = false;
	frameList: QrFrame[] = [];
	focused?: QrFrame;
	typed: string[] = [];
	enters = 0;
	navigationListeners = new Set<() => void>();
	destroyedListeners = new Set<() => void>();
	constructor(public url: string) {}
	isDestroyed = () => this.destroyed;
	getURL = () => this.url;
	isLoading = () => this.loading;
	frames = () => this.frameList;
	async insertText(text: string): Promise<void> {
		if (!this.focused) throw new Error("nothing is focused");
		this.typed.push(text);
		this.focused.holds = true;
	}
	pressEnter = () => {
		this.enters += 1;
	};
	reloadFresh = () => undefined;
	onNavigation = (listener: () => void) => {
		this.navigationListeners.add(listener);
		return () => this.navigationListeners.delete(listener);
	};
	onDestroyed = (listener: () => void) => {
		this.destroyedListeners.add(listener);
		return () => this.destroyedListeners.delete(listener);
	};
	get top(): QrFrame {
		return this.frameList[0]!;
	}
	navigate(url: string): void {
		this.url = url;
		this.top.url = url;
		for (const listener of [...this.navigationListeners]) listener();
	}
}

function makeTab(page: QrPage, temporary?: boolean): SignInTab & { sealed: boolean; seals: number } {
	const tab: SignInTab & { sealed: boolean; seals: number } = {
		tabId: "t1",
		contents: page,
		sealed: false,
		seals: 0,
		seal() {
			tab.sealed = true;
			tab.seals += 1;
		},
		unseal() {
			tab.sealed = false;
		},
		...(temporary === undefined ? {} : { profile: () => ({ temporary }) }),
	};
	return tab;
}

let dir: string;
let store: BrowserLoginStore;
let clock = 5_000_000;
let published: BrowserSignInState[] = [];
let opened: string[] = [];
let present = true;

function build() {
	return createBrowserSignIn({
		store,
		lookupProject: async () => ({ id: "p1", name: "Demo" }),
		publish: (state) => published.push(JSON.parse(JSON.stringify(state))),
		openBrowserPanel: (sessionId) => opened.push(sessionId),
		ownerPresent: () => present,
		now: () => clock,
		// The page is looked at on the virtual clock; a real turn lets the test run in between.
		sleep: async (ms) => {
			clock += ms;
			await new Promise((resolve) => setTimeout(resolve, 0));
		},
	});
}

async function until<T>(read: () => T | undefined | false, what = "the test condition"): Promise<T> {
	for (let attempt = 0; attempt < 600; attempt += 1) {
		const value = read();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
	throw new Error(`timed out waiting for ${what}`);
}

const cards = (): BrowserSignInCard[] => published[published.length - 1]?.cards ?? [];
const card = (): BrowserSignInCard | undefined => cards()[0];

function qrPage(url = `${SITE}/login`, code = "made-up-code-1"): QrPage {
	const page = new QrPage(url);
	const top = new QrFrame(page, url, true);
	top.candidates = [codeCandidate(code)];
	page.frameList = [top];
	return page;
}

async function open(signIn: ReturnType<typeof build>, page: QrPage, tab = makeTab(page)) {
	const result = signIn.request({ sessionId: "s1", tab, waitMs: 30_000 });
	await until(card, "the card");
	clock += 1_000;
	return { result, tab };
}

const answer = (signIn: ReturnType<typeof build>, input: BrowserSignInAnswer) => signIn.answer(input);

beforeEach(() => {
	dir = mkdtempSync(path.join(os.tmpdir(), "ao-qr-"));
	store = createBrowserLoginStore({ filePath: path.join(dir, "logins.json"), cipher: () => cipher });
	clock = 5_000_000;
	published = [];
	opened = [];
	present = true;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the QR card", () => {
	it("shows the page's own code with the real address, and seals the tab", async () => {
		const signIn = build();
		const page = qrPage();
		const { tab } = await open(signIn, page);
		const shown = card()!;
		expect(shown.kind).toBe("qr");
		expect(shown.origin).toBe(SITE);
		expect(shown.host).toBe("bank.example.test");
		expect(shown.canSave).toBe(false);
		expect(shown.canAuto).toBe(false);
		expect(shown.qr).toMatchObject({ status: "ready", route: "scan", passwordAvailable: false, canRefresh: false });
		expect(shown.qr?.image).toMatch(/^data:image\/png;base64,/);
		expect(tab.sealed).toBe(true);
		await answer(signIn, { id: shown.id, action: "decline" });
		signIn.dispose();
	});

	it("never lets the code, its picture or its text reach the agent", async () => {
		const signIn = build();
		const page = qrPage(`${SITE}/login`, "made-up-secret-session-token");
		const { result } = await open(signIn, page);
		const image = card()!.qr!.image!;
		await answer(signIn, { id: card()!.id, action: "decline" });
		const heard = await result;
		expect(heard).toEqual({ outcome: "declined" });
		expect(JSON.stringify(heard)).not.toContain(image.slice(30, 80));
		// Only Ayo's own window ever gets the picture: it is in no other state, and the text of the code is in none.
		expect(JSON.stringify(published)).not.toContain("made-up-secret-session-token");
		signIn.dispose();
	});

	it("marks a bank site and a Temporary profile on the card", async () => {
		const signIn = build();
		const page = qrPage("https://mijn.ing.nl/inloggen");
		await open(signIn, page, makeTab(page, true));
		expect(card()!.qr).toMatchObject({ sensitive: true, temporary: true });
		await answer(signIn, { id: card()!.id, action: "decline" });
		signIn.dispose();
	});

	it("marks a named profile and an ordinary site as neither", async () => {
		const signIn = build();
		const page = qrPage();
		await open(signIn, page, makeTab(page, false));
		expect(card()!.qr).toMatchObject({ sensitive: false, temporary: false });
		await answer(signIn, { id: card()!.id, action: "decline" });
		signIn.dispose();
	});

	it("follows a code the page replaces, and never shows an expired one", async () => {
		const signIn = build();
		const page = qrPage();
		await open(signIn, page);
		const first = card()!.qr!.image;
		// The page draws a new code.
		page.top.candidates = [codeCandidate("made-up-code-2")];
		const second = await until(() => (card()!.qr?.image && card()!.qr!.image !== first ? card()!.qr!.image : undefined), "the new code");
		expect(second).not.toBe(first);
		// The page covers the code (an "expired" layer): the picture goes away at once.
		page.top.candidates = [codeCandidate("made-up-code-2", { covered: true, refresh: true })];
		await until(() => card()!.qr?.status === "refreshing" && card()!.qr, "the refreshing state");
		expect(card()!.qr?.image).toBeUndefined();
		expect(card()!.qr?.canRefresh).toBe(true);
		// A blurred code is no better.
		page.top.candidates = [codeCandidate("made-up-code-2", { faded: true })];
		await until(() => card()!.qr?.canRefresh === false && card()!.qr, "the blurred state");
		expect(card()!.qr?.image).toBeUndefined();
		// And the page recovers with a fresh one.
		page.top.candidates = [codeCandidate("made-up-code-3")];
		await until(() => card()!.qr?.status === "ready" && card()!.qr?.image, "the third code");
		// At no moment did a covered or blurred code have a picture on the card.
		for (const state of published) for (const item of state.cards) if (item.qr?.status === "refreshing") expect(item.qr.image).toBeUndefined();
		await answer(signIn, { id: card()!.id, action: "decline" });
		signIn.dispose();
	});

	it("says the code is being refreshed while the page has none, then shows the next one", async () => {
		const signIn = build();
		const page = qrPage();
		await open(signIn, page);
		page.top.candidates = [];
		await until(() => card()?.qr?.status === "refreshing" && card(), "the refreshing state");
		expect(card()!.qr?.image).toBeUndefined();
		page.top.candidates = [codeCandidate("made-up-code-2")];
		await until(() => card()?.qr?.status === "ready" && card(), "the next code");
		await answer(signIn, { id: card()!.id, action: "decline" });
		signIn.dispose();
	});

	it("presses the page's own button for a new code when the owner asks", async () => {
		const signIn = build();
		const page = qrPage();
		await open(signIn, page);
		page.top.candidates = [codeCandidate("made-up-code-1", { covered: true, refresh: true })];
		await until(() => card()!.qr?.canRefresh && card(), "the New code button");
		expect(page.top.refreshes).toBe(0);
		await answer(signIn, { id: card()!.id, action: "qr-refresh" });
		expect(page.top.refreshes).toBe(1);
		await answer(signIn, { id: card()!.id, action: "decline" });
		signIn.dispose();
	});

	it("notices the sign-in by itself, ends the card and tells the agent signed_in", async () => {
		const signIn = build();
		const page = qrPage();
		const { result, tab } = await open(signIn, page);
		page.top.candidates = [];
		expect(await result).toEqual({ outcome: "signed_in" });
		expect(cards()).toHaveLength(0);
		expect(tab.sealed).toBe(false);
		expect(signIn.state().notices.some((notice) => notice.kind === "signed_in" && notice.host === "bank.example.test")).toBe(true);
		signIn.dispose();
	});

	it("does not end the card for a short gap while the page fetches a new code", async () => {
		const signIn = build();
		const page = qrPage();
		await open(signIn, page);
		page.top.candidates = [];
		await until(() => card()?.qr?.status === "refreshing" && card(), "the gap");
		// Three seconds later the page has a code again: still the same card.
		clock += 3_000;
		page.top.candidates = [codeCandidate("made-up-code-2")];
		await until(() => card()?.qr?.status === "ready" && card(), "the new code");
		expect(cards()).toHaveLength(1);
		await answer(signIn, { id: card()!.id, action: "decline" });
		signIn.dispose();
	});

	it("does not end the card while the page waits for a step on the phone", async () => {
		const signIn = build();
		const page = qrPage();
		const { result } = await open(signIn, page);
		let ended = false;
		void result.then(() => {
			ended = true;
		});
		// The code was taken; the page now shows a number to compare on the phone.
		page.top.candidates = [];
		page.top.token = "48";
		await until(() => card()?.qr?.status === "confirm" && card(), "the confirm state");
		expect(card()!.qr?.pageCode).toBe("48");
		// A long time passes: still open.
		for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
		clock += 120_000;
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(ended).toBe(false);
		expect(cards()).toHaveLength(1);
		// The number goes away and the page is signed in.
		page.top.token = undefined;
		expect(await result).toEqual({ outcome: "signed_in" });
		signIn.dispose();
	});

	it("moves to a password card when the page asks for a password instead", async () => {
		const signIn = build();
		const page = qrPage();
		await open(signIn, page);
		page.top.candidates = [];
		page.top.inspection = { ...WITH_PASSWORD };
		const converted = await until(() => (card()?.kind === "password" ? card() : undefined), "the password card");
		expect(converted.qr).toBeUndefined();
		await answer(signIn, { id: converted.id, action: "decline" });
		signIn.dispose();
	});

	it("asks for the one-time code when the page wants it after the scan", async () => {
		const signIn = build();
		const page = qrPage();
		const { result } = await open(signIn, page);
		page.top.candidates = [];
		page.top.inspection = { password: 0, code: 1, text: 0, captcha: false, getForm: false };
		expect(await result).toEqual({ outcome: "needs_code" });
		signIn.dispose();
	});

	it("treats a page that moved to an address that asks for nothing as signed in", async () => {
		const signIn = build();
		const page = qrPage();
		const { result } = await open(signIn, page);
		page.top.candidates = [];
		page.navigate("https://app.example.test/home");
		expect(await result).toEqual({ outcome: "signed_in" });
		signIn.dispose();
	});

	it("ends with needs_browser when the new address asks for a sign-in too", async () => {
		const signIn = build();
		const page = qrPage();
		const { result } = await open(signIn, page);
		page.top.candidates = [];
		page.top.inspection = { ...WITH_PASSWORD };
		page.navigate("https://idp.example.test/login");
		expect(await result).toEqual({ outcome: "needs_browser", reason: "page_changed" });
		signIn.dispose();
	});

	it("never reads a code from another origin, a frame or the top page", async () => {
		const signIn = build();
		const page = new QrPage(`${SITE}/login`);
		const top = new QrFrame(page, `${SITE}/login`, true);
		const ad = new QrFrame(page, "https://ads.example.test/banner", false);
		ad.candidates = [codeCandidate("an-advertisement")];
		page.frameList = [top, ad];
		expect(await signIn.request({ sessionId: "s1", tab: makeTab(page), waitMs: 1_000 })).toEqual({ outcome: "needs_browser", reason: "no_login_page" });
		expect(ad.scripts).toEqual([]);
		// A frame of the same origin is read.
		const own = new QrFrame(page, `${SITE}/frame`, false);
		own.candidates = [codeCandidate("made-up-frame-code")];
		page.frameList = [top, own];
		const { result } = await open(signIn, page);
		expect(card()!.kind).toBe("qr");
		await answer(signIn, { id: card()!.id, action: "decline" });
		await result;
		signIn.dispose();
	});

	it("shows a password card with a link to the code when the page has both, and goes back and forth", async () => {
		const signIn = build();
		const page = qrPage();
		page.top.inspection = { ...WITH_PASSWORD };
		await open(signIn, page);
		expect(card()).toMatchObject({ kind: "password", qrAvailable: true });
		const id = card()!.id;
		await answer(signIn, { id, action: "use-qr" });
		expect(card()).toMatchObject({ id, kind: "qr" });
		expect(card()!.qr).toMatchObject({ status: "ready", passwordAvailable: true });
		await answer(signIn, { id, action: "use-password" });
		expect(card()).toMatchObject({ id, kind: "password", qrAvailable: true });
		await answer(signIn, { id, action: "decline" });
		signIn.dispose();
	});

	it("shows no card when nothing on the page looks like a sign-in", async () => {
		const signIn = build();
		const page = qrPage();
		page.top.candidates = [];
		expect(await signIn.request({ sessionId: "s1", tab: makeTab(page), waitMs: 1_000 })).toEqual({ outcome: "needs_browser", reason: "no_login_page" });
		signIn.dispose();
	});

	it("takes owner answers only from someone at the computer and not too soon", async () => {
		const signIn = build();
		const page = qrPage();
		const { result } = await open(signIn, page);
		page.top.candidates = [codeCandidate("made-up-code-1", { covered: true, refresh: true })];
		await until(() => card()!.qr?.canRefresh && card(), "the New code button");
		present = false;
		expect(await answer(signIn, { id: card()!.id, action: "qr-refresh" })).toBe(false);
		expect(page.top.refreshes).toBe(0);
		present = true;
		await answer(signIn, { id: card()!.id, action: "decline" });
		await result;
		signIn.dispose();
	});

	it("takes a Temporary profile owner to the Browser panel and tells the agent why the card ended", async () => {
		const signIn = build();
		const page = qrPage();
		const { result } = await open(signIn, page, makeTab(page, true));
		await answer(signIn, { id: card()!.id, action: "choose-profile" });
		expect(await result).toEqual({ outcome: "needs_browser", reason: "choose_profile" });
		expect(opened).toEqual(["s1"]);
		signIn.dispose();
	});

	it("ignores choose-profile on a tab that already has a named profile", async () => {
		const signIn = build();
		const page = qrPage();
		const { result } = await open(signIn, page, makeTab(page, false));
		await answer(signIn, { id: card()!.id, action: "choose-profile" });
		expect(card()?.kind).toBe("qr");
		await answer(signIn, { id: card()!.id, action: "decline" });
		await result;
		signIn.dispose();
	});

	it("ends the card when the tab is closed or the session ends", async () => {
		const signIn = build();
		const page = qrPage();
		const { result } = await open(signIn, page);
		page.destroyed = true;
		for (const listener of [...page.destroyedListeners]) listener();
		expect(await result).toEqual({ outcome: "needs_browser", reason: "tab_closed" });
		signIn.dispose();
	});
});

describe("the code route (WhatsApp)", () => {
	const whatsappPage = () => {
		const page = qrPage(`${WHATSAPP_ORIGIN}/`);
		page.top.offered = true;
		return page;
	};

	it("offers it only where the page has the link", async () => {
		const signIn = build();
		const page = qrPage(`${WHATSAPP_ORIGIN}/`);
		page.top.offered = false;
		await open(signIn, page);
		expect(card()!.qr?.codeRoute).toBe(false);
		await answer(signIn, { id: card()!.id, action: "decline" });
		const other = qrPage();
		other.top.offered = true;
		await open(signIn, other);
		expect(card()!.qr?.codeRoute).toBe(false);
		await answer(signIn, { id: card()!.id, action: "decline" });
		signIn.dispose();
	});

	it("types the number into the page's field and puts the page's 8-character code on the card", async () => {
		const signIn = build();
		const page = whatsappPage();
		const { result } = await open(signIn, page);
		expect(card()!.qr?.codeRoute).toBe(true);
		const id = card()!.id;
		await answer(signIn, { id, action: "qr-use-code" });
		expect(card()!.qr?.route).toBe("phone");
		await answer(signIn, { id, action: "qr-phone", phone: PHONE });
		const shown = await until(() => (card()?.qr?.route === "code" ? card()!.qr : undefined), "the code");
		expect(shown.pairingCode).toBe("ABCD-1234");
		// The number went in with insertText, like a password, once, and is in no script and no state.
		expect(page.typed).toEqual([PHONE]);
		expect(page.top.scripts.some((script) => script.includes("31 6 12345678"))).toBe(false);
		expect(JSON.stringify(published)).not.toContain("12345678");
		expect(page.top.holds).toBe(false);
		// Back to the picture.
		await answer(signIn, { id, action: "qr-scan" });
		expect(card()!.qr?.route).toBe("scan");
		expect(card()!.qr?.pairingCode).toBeUndefined();
		await answer(signIn, { id, action: "decline" });
		await result;
		signIn.dispose();
	});

	it("falls back to the browser when the page did not show a code", async () => {
		const signIn = build();
		const page = whatsappPage();
		page.top.pairing = null;
		const { result } = await open(signIn, page);
		const id = card()!.id;
		await answer(signIn, { id, action: "qr-use-code" });
		await answer(signIn, { id, action: "qr-phone", phone: PHONE });
		const failed = await until(() => (card()?.qr?.routeError ? card()!.qr : undefined), "the failure");
		expect(failed.route).toBe("phone");
		expect(page.top.holds).toBe(false);
		await answer(signIn, { id, action: "open-browser" });
		expect(opened).toEqual(["s1"]);
		await answer(signIn, { id, action: "decline" });
		await result;
		signIn.dispose();
	});

	it("never says signed_in when the picture left because the owner chose the phone route and it failed", async () => {
		const signIn = build();
		const page = whatsappPage();
		page.top.pairing = null;
		page.top.dropsCodeOnStart = true;
		const { result } = await open(signIn, page);
		let settled: unknown;
		void result.then((value) => (settled = value));
		const id = card()!.id;
		await answer(signIn, { id, action: "qr-use-code" });
		await answer(signIn, { id, action: "qr-phone", phone: PHONE });
		await until(() => (card()?.qr?.routeError ? card()!.qr : undefined), "the failure");
		// Far longer than the time a vanished code needs to count as signed in.
		for (let round = 0; round < 6; round += 1) {
			clock += 5_000;
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
		expect(settled).toBeUndefined();
		expect(card()?.qr?.routeError).toBe("failed");
		expect(published.some((state) => state.notices.some((notice) => notice.kind === "signed_in"))).toBe(false);
		await answer(signIn, { id, action: "open-browser" });
		expect(opened).toEqual(["s1"]);
		await answer(signIn, { id, action: "decline" });
		expect(await result).toEqual({ outcome: "declined" });
		signIn.dispose();
	});

	it("keeps the card with an error when the shown code stops being readable", async () => {
		const signIn = build();
		const page = whatsappPage();
		page.top.dropsCodeOnStart = true;
		const { result } = await open(signIn, page);
		let settled: unknown;
		void result.then((value) => (settled = value));
		const id = card()!.id;
		await answer(signIn, { id, action: "qr-use-code" });
		await answer(signIn, { id, action: "qr-phone", phone: PHONE });
		await until(() => (card()?.qr?.route === "code" ? card()!.qr : undefined), "the code");
		page.top.pairing = null; // the page layout changed: nothing matches any more
		await until(() => (card()?.qr?.routeError ? card()!.qr : undefined), "the error");
		for (let round = 0; round < 6; round += 1) {
			clock += 5_000;
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
		expect(settled).toBeUndefined();
		expect(card()?.qr?.route).toBe("phone");
		await answer(signIn, { id, action: "decline" });
		await result;
		signIn.dispose();
	});

	it("still ends the card when the page moves on after the owner typed the code on the phone", async () => {
		const signIn = build();
		const page = whatsappPage();
		page.top.dropsCodeOnStart = true;
		const { result } = await open(signIn, page);
		const id = card()!.id;
		await answer(signIn, { id, action: "qr-use-code" });
		await answer(signIn, { id, action: "qr-phone", phone: PHONE });
		await until(() => (card()?.qr?.route === "code" ? card()!.qr : undefined), "the code");
		page.top.pairing = null;
		page.navigate(`${WHATSAPP_ORIGIN}/chats`);
		expect(await result).toEqual({ outcome: "signed_in" });
		signIn.dispose();
	});

	it("takes Not now while the phone route is working, and presses and types nothing after it", async () => {
		const signIn = build();
		const page = whatsappPage();
		let release = () => undefined as void;
		page.top.stall = { promise: new Promise<void>((resolve) => (release = resolve)), release: () => release() };
		const { result } = await open(signIn, page);
		const id = card()!.id;
		await answer(signIn, { id, action: "qr-use-code" });
		// The answer returns at once, the route keeps working in the page.
		await answer(signIn, { id, action: "qr-phone", phone: PHONE });
		await answer(signIn, { id, action: "decline" });
		expect(await result).toEqual({ outcome: "declined" });
		page.top.stall.release();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(page.typed).toEqual([]);
		expect(page.top.pressed).toEqual([]);
		expect(page.top.holds).toBe(false);
		signIn.dispose();
	});

	it("ends the card as signed_in when the page went on in place after the code was typed on the phone", async () => {
		const signIn = build();
		const page = whatsappPage();
		page.top.dropsCodeOnStart = true;
		const { result } = await open(signIn, page);
		const id = card()!.id;
		await answer(signIn, { id, action: "qr-use-code" });
		await answer(signIn, { id, action: "qr-phone", phone: PHONE });
		await until(() => (card()?.qr?.route === "code" ? card()!.qr : undefined), "the code");
		// The page replaces the code with the chats on the same address: no navigation, no login control left.
		page.top.pairing = null;
		page.top.wentOn = true;
		expect(await result).toEqual({ outcome: "signed_in" });
		expect(cards()).toHaveLength(0);
		signIn.dispose();
	});

	it("shows a working state while the phone route runs, and takes no second number", async () => {
		const signIn = build();
		const page = whatsappPage();
		let release = () => undefined as void;
		page.top.stall = { promise: new Promise<void>((resolve) => (release = resolve)), release: () => release() };
		const { result } = await open(signIn, page);
		const id = card()!.id;
		await answer(signIn, { id, action: "qr-use-code" });
		await answer(signIn, { id, action: "qr-phone", phone: PHONE });
		expect(card()!.qr?.phoneWorking).toBe(true);
		await answer(signIn, { id, action: "qr-phone", phone: "+31 6 11111111" });
		page.top.stall.release();
		await until(() => (card()?.qr?.route === "code" ? card()!.qr : undefined), "the code");
		expect(card()!.qr?.phoneWorking).toBeUndefined();
		expect(page.typed).toEqual([PHONE]);
		await answer(signIn, { id, action: "decline" });
		await result;
		signIn.dispose();
	});

	it("refuses a number that is not a phone number, and a code route on another site", async () => {
		const signIn = build();
		const page = whatsappPage();
		const { result } = await open(signIn, page);
		const id = card()!.id;
		await answer(signIn, { id, action: "qr-use-code" });
		for (const bad of ["", "abc", "1;alert(1)", "+31 6 12345678 <script>"]) {
			await answer(signIn, { id, action: "qr-phone", phone: bad });
		}
		expect(page.typed).toEqual([]);
		await answer(signIn, { id, action: "decline" });
		await result;
		const other = qrPage();
		other.top.offered = true;
		const second = await open(signIn, other);
		await answer(signIn, { id: card()!.id, action: "qr-use-code" });
		expect(card()!.qr?.route).toBe("scan");
		await answer(signIn, { id: card()!.id, action: "decline" });
		await second.result;
		signIn.dispose();
	});
});
