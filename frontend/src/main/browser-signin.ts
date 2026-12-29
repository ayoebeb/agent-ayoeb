// The sign-in card, from the main process side.
//
// An agent that meets a login page runs `ao browser sign-in`. This coordinator
// shows the owner a card in that agent's chat, takes the password from the
// card (one IPC call from Ayo's own window), types it into the page and reports
// only an outcome. The agent never sees the password.
//
// What this module guarantees, and the tests pin down:
//  - the site comes from the live page, not from the agent (parseSignInOrigin);
//  - before every fill the tab, the frame and the exact origin are checked
//    again, and a navigation while the card is open cancels the request;
//  - the password is typed with insertText, so it is never part of a script
//    that a debugger could read, and only into a same-origin frame;
//  - while a card is open and until the page has moved on, the tab is sealed
//    (SignInTab.seal) so no agent command or CDP call can read it back;
//  - the password is dropped from memory as soon as it was typed.
//
// The one-time code is different, and the docs say so: when a site asks for a
// code the agent may read it from the owner's email with its own email tool, so
// the agent sees the code (it never sees the password). What Ayo guards is the
// entering: only after the owner allowed it on a card, only on the tab and exact
// origin the card shows, only once per permission, and only for ten minutes.
// The code is never stored or logged.
import { randomUUID } from "node:crypto";
import type {
	BrowserSavedLogin,
	BrowserSignInAnswer,
	BrowserSignInCard,
	BrowserSignInOutcome,
	BrowserSignInQr,
	BrowserSignInState,
} from "../shared/browser-signin";
import type { BrowserLoginStore } from "./browser-login-store";
import {
	focusFieldScript,
	HOLDS_SECRET_SCRIPT,
	INSPECT_SCRIPT,
	isBankOrPaymentSite,
	mayAlwaysAllowCode,
	mayAutoSignIn,
	parseInspection,
	parseSignInOrigin,
	SCRUB_SCRIPT,
	SUBMIT_SCRIPT,
	sameOrigin,
	type FieldRole,
	type FrameInspection,
} from "./browser-signin-policy";
import {
	isQrImage,
	type DecodeBudget,
	parseQrScan,
	QR_REFRESH_SCRIPT,
	QR_SCAN_SCRIPT,
	readQr,
	type QrDecodeCache,
	type QrReading,
} from "./browser-signin-qr";
import { codeRouteFor, parsePairingCode, parsePhone, type CodeRouteAdapter } from "./browser-signin-whatsapp";

/** One frame of the page, as far as sign-in needs it. */
export type SignInFrame = {
	url: string;
	isTop: boolean;
	executeJavaScript(code: string): Promise<unknown>;
};

/** The tab being signed in, as far as sign-in needs it. Implemented over WebContents. */
export type SignInContents = {
	id: number;
	isDestroyed(): boolean;
	getURL(): string;
	isLoading(): boolean;
	/** Top frame first. */
	frames(): SignInFrame[];
	/** Types into the focused field of the focused frame; never part of a script. */
	insertText(text: string): Promise<void>;
	pressEnter(): void;
	/** Loads the current address again from a clean document. */
	reloadFresh(): void;
	/** A navigation of the top frame started or committed (not a same-document one that keeps the address). */
	onNavigation(listener: () => void): () => void;
	onDestroyed(listener: () => void): () => void;
	/** A small picture and the title of the page, for the chat. Never called while a field holds a secret. */
	capture?(): Promise<{ title: string; image: string } | null>;
};

export type SignInTab = {
	tabId: string;
	contents: SignInContents;
	/** Blocks every read path of this tab until unseal. */
	seal(): void;
	unseal(): void;
	/** Whether the tab keeps its sign-in: false for the Temporary profile, which is forgotten when the chat closes. */
	profile?: () => { temporary: boolean };
};

export type SignInRefHooks = {
	/** Focuses the element an agent ref names, using the native automation. */
	focusRef(ref: string): Promise<void>;
	clickRef(ref: string): Promise<void>;
};

export type BrowserSignInRequest = {
	sessionId: string;
	tab: SignInTab;
	refs?: { user?: string; password?: string; submit?: string };
	hooks?: SignInRefHooks;
	/** How long this call may wait for the owner before it reports "pending". */
	waitMs: number;
	signal?: AbortSignal;
};

export type BrowserSignInResult =
	| { pending: true }
	| { pending?: false; outcome: BrowserSignInOutcome; reason?: string };

export class BrowserSignInError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

export type BrowserSignInDeps = {
	store: BrowserLoginStore;
	/** A fresh lookup, never cached: the project may have been deleted a moment ago. */
	lookupProject: (sessionId: string) => Promise<{ id: string; name: string } | undefined>;
	/** Tells Ayo's own window what to show. */
	publish: (state: BrowserSignInState) => void;
	/** Opens the Browser panel for the session in Ayo's own window. */
	openBrowserPanel: (sessionId: string) => void;
	/** Whether the owner is at the computer: Ayo's window has focus. */
	ownerPresent?: () => boolean;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	/** How long a script in a page may take before the page counts as not answering. */
	scriptTimeoutMs?: number;
	/** The "link with a phone number" adapter for an origin. Only tests set this, to reach the adapter on a local page. */
	codeRouteFor?: (origin: string) => CodeRouteAdapter | null;
};

const REQUEST_LIFETIME_MS = 10 * 60_000;
const RESULT_TIMEOUT_MS = 12_000;
const RESULT_POLL_MS = 300;
const WRONG_PASSWORD_SETTLE_MS = 2_500;
const SIGNED_IN_SETTLE_MS = 1_500;
const NEXT_STEP_TIMEOUT_MS = 8_000;
const MIN_ANSWER_AGE_MS = 250;
const FAILURE_MEMORY_MS = 10 * 60_000;
const MAX_REQUESTS_PER_MINUTE = 6;
const MAX_NOTICES = 5;
const SCRIPT_TIMEOUT_MS = 4_000;
const LOAD_WAIT_MS = 3_000;
/** An outcome nobody was waiting for is kept this long for the agent's next call. */
const RESULT_MEMORY_MS = 60_000;
const MAX_PASSWORD_LENGTH = 1024;
const MAX_ACCOUNT_LENGTH = 256;
const MAX_CODE_LENGTH = 32;
const CODE_PERMISSION_MS = 10 * 60_000;
const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 -]{2,31}$/;
/** How often the page is looked at while a QR card is open. A code the page replaces is gone from the card by the next look. */
/** A page that redraws all the time gets at most this many decodes of new pictures per window. */
const QR_DECODES_PER_WINDOW = 6;
const QR_DECODE_WINDOW_MS = 2_000;
const QR_POLL_MS = 600;
/** A card whose page cannot be read for this long stops showing its picture. */
const QR_STALE_MS = 3_000;
/**
 * The code is gone and nothing else asks for a sign-in: the page counts as signed
 * in only after this long, so a gap while the page fetches a new code is not
 * mistaken for it. Shorter when the page navigated.
 */
const QR_GONE_SETTLE_MS = 6_000;
const QR_GONE_NAVIGATED_SETTLE_MS = 2_500;
/** A page on another origin that is still loading after this long ends the card. */
const QR_NEW_ORIGIN_WAIT_MS = 10_000;
const QR_PHONE_STEP_TIMEOUT_MS = 4_000;
const QR_PAIRING_CODE_TIMEOUT_MS = 20_000;

class ScriptTimeout extends Error {}

/** Results worth giving to the agent's next call when nobody was waiting for them. */
const REMEMBERED_OUTCOMES = new Set<BrowserSignInOutcome>(["signed_in", "wrong_password", "needs_code", "declined"]);

/** What the typing helpers need to know: a password request and a code card both are one. */
type Target = {
	finished: boolean;
	filled: boolean;
	tab: SignInTab;
	origin: string;
	request: { refs?: BrowserSignInRequest["refs"]; hooks?: SignInRefHooks };
};

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; done: boolean };

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	const item: Deferred<T> = { promise, done: false, resolve: (value) => {
		if (item.done) return;
		item.done = true;
		resolve(value);
	} };
	return item;
}

type CodeResult = { outcome: BrowserSignInOutcome; reason?: string };

/** The sign-in reached a page that asks for a one-time code. Lives until the page moves on or ten minutes pass. */
type CodeContext = {
	sessionId: string;
	tab: SignInTab;
	origin: string;
	host: string;
	url: string;
	project?: { id: string; name: string };
	/** A typed password the owner wants saved, kept until the code worked. */
	deferredSave?: { account: string; password: string; auto: boolean };
	entry?: CodeEntry;
	busy: boolean;
	disposers: Array<() => void>;
	timer: ReturnType<typeof setTimeout>;
};

/** The card that asks to fill in the code, and the one permission it can give. */
type CodeEntry = Target & {
	id: string;
	ctx: CodeContext;
	card: BrowserSignInCard;
	/** Always allowed: no card, unless the agent finds no code and the owner has to type it. */
	hidden: boolean;
	grant?: { expiresAt: number; used: boolean };
	/** Settles when the owner decided (code_allowed, declined) or, if the owner types, with "owner_types". */
	decision: Deferred<CodeResult | "owner_types">;
	/** Settles when the card is gone, with what the agent hears. */
	final: Deferred<CodeResult>;
	busy: boolean;
	timer: ReturnType<typeof setTimeout>;
	/** How many agent calls are waiting on this card right now. */
	waiters?: number;
};

/** What a QR card keeps between two looks at the page. Memory only: no picture and no text of a code is kept past the card. */
type QrWatch = {
	looping: boolean;
	/** Fingerprint of the code on the card now. */
	hash?: string;
	/** When the page last answered with a readable state. */
	lastOkAt: number;
	/** Since when no code, no field and no sign-in prompt has been on the page. */
	goneSince?: number;
	/** The page navigated while the card was open. */
	navigated: boolean;
	/** A code was shown at least once: only then can its disappearing mean "signed in". */
	shown: boolean;
	/** The top page moved to another origin. */
	newOriginSince?: number;
	adapter: CodeRouteAdapter | null;
	cache: QrDecodeCache;
	/** How often a picture never seen before is decoded. */
	budget: DecodeBudget;
	/** The phone-number route is pressing the page's controls: only "Not now" is taken meanwhile. */
	phoneRunning?: boolean;
};

type Pending = {
	id: string;
	card: BrowserSignInCard;
	qr?: QrWatch;
	request: BrowserSignInRequest;
	tab: SignInTab;
	origin: string;
	host: string;
	project?: { id: string; name: string };
	/** Settles with the outcome the agent gets. */
	result: Promise<{ outcome: BrowserSignInOutcome; reason?: string }>;
	finish: (outcome: BrowserSignInOutcome, reason?: string) => void;
	finished: boolean;
	/** The page was typed into: the tab stays sealed until the page moves on. */
	filled: boolean;
	busy: boolean;
	disposers: Array<() => void>;
	timer: ReturnType<typeof setTimeout>;
	/** How many agent calls are waiting on this card right now. */
	waiters?: number;
};

type Inspection = { frame: SignInFrame; inspection: FrameInspection };

function emptyState(): BrowserSignInState {
	return { cards: [], notices: [] };
}

export function createBrowserSignIn(deps: BrowserSignInDeps) {
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const lastResults = new Map<string, { tabId: string; contentsId: number; origin: string; outcome: BrowserSignInOutcome; reason?: string; at: number }>();
	const lastCodeResults = new Map<string, { tabId: string; contentsId: number; result: CodeResult; at: number }>();
	const pending = new Map<string, Pending>();
	const bySession = new Map<string, string>();
	const recentRequests = new Map<string, number[]>();
	// A wrong password on this exact origin and account: the next card says so, and
	// "by itself" stays off until the owner has typed a new password.
	const failures = new Map<string, number>();
	let notices: BrowserSignInState["notices"] = [];
	const contexts = new Map<string, CodeContext>();
	const codeEntries = new Map<string, CodeEntry>();

	const snapshotCards = (): BrowserSignInState["cards"] => {
		const cards: BrowserSignInState["cards"] = [];
		for (const entry of pending.values()) cards.push({ ...entry.card });
		for (const entry of codeEntries.values()) {
			if (!entry.hidden) cards.push({ ...entry.card, ...(entry.card.code ? { code: { ...entry.card.code } } : {}) });
		}
		return cards;
	};

	const publish = (): void => {
		const state = emptyState();
		state.cards = snapshotCards();
		state.notices = notices.map((notice) => ({ ...notice }));
		deps.publish(state);
	};

	const failureKey = (origin: string): string => origin;
	const recentFailure = (origin: string): boolean => {
		const at = failures.get(failureKey(origin));
		return at !== undefined && now() - at < FAILURE_MEMORY_MS;
	};

	const throttle = (sessionId: string): void => {
		const cutoff = now() - 60_000;
		const recent = (recentRequests.get(sessionId) ?? []).filter((at) => at > cutoff);
		if (recent.length >= MAX_REQUESTS_PER_MINUTE) {
			recentRequests.set(sessionId, recent);
			throw new BrowserSignInError("BROWSER_SIGNIN_RATE_LIMITED", "Too many sign-in requests. Wait a minute before asking again.");
		}
		recent.push(now());
		recentRequests.set(sessionId, recent);
	};

	const tabAlive = (tab: SignInTab): boolean => !tab.contents.isDestroyed();

	/** Runs a page script with a time limit: a page that never answers must not hang a sign-in. */
	const runScript = (frame: SignInFrame, code: string): Promise<unknown> =>
		new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => reject(new ScriptTimeout()), deps.scriptTimeoutMs ?? SCRIPT_TIMEOUT_MS);
			timer.unref?.();
			frame.executeJavaScript(code).then(
				(value) => {
					clearTimeout(timer);
					resolve(value);
				},
				(error: unknown) => {
					clearTimeout(timer);
					reject(error);
				},
			);
		});

	/** Gives a page that is still loading a moment to finish before it is looked at. */
	const waitForLoad = async (tab: SignInTab): Promise<void> => {
		const until = now() + LOAD_WAIT_MS;
		while (tabAlive(tab) && tab.contents.isLoading() && now() < until) await sleep(100);
	};

	/**
	 * Looks at the top frame and every same-origin frame. Other origins are never
	 * entered. `failed` says that a script threw or timed out, so "nothing found"
	 * is not mistaken for "no login page".
	 */
	const inspectPageChecked = async (tab: SignInTab, origin: string): Promise<{ found: Inspection[]; failed: boolean }> => {
		const found: Inspection[] = [];
		let failed = false;
		for (const frame of tab.contents.frames()) {
			if (!sameOrigin(frame.url, origin)) continue;
			let raw: unknown;
			try {
				raw = await runScript(frame, INSPECT_SCRIPT);
			} catch {
				failed = true;
				continue;
			}
			const inspection = parseInspection(raw);
			if (inspection) found.push({ frame, inspection });
			else failed = true;
		}
		return { found, failed };
	};
	const inspectPage = async (tab: SignInTab, origin: string): Promise<Inspection[]> => (await inspectPageChecked(tab, origin)).found;

	const topOrigin = (tab: SignInTab): string | null => parseSignInOrigin(tab.contents.getURL())?.origin ?? null;

	/** The check made again right before anything is typed. */
	const pageStillMatches = (entry: Target): boolean =>
		!entry.finished && tabAlive(entry.tab) && topOrigin(entry.tab) === entry.origin;

	const dispose = (entry: Pending): void => {
		clearTimeout(entry.timer);
		for (const stop of entry.disposers.splice(0)) stop();
	};

	/** Clears what this module typed. True when nothing is left in a field. */
	const scrub = async (tab: SignInTab): Promise<boolean> => {
		if (!tabAlive(tab)) return true;
		let clean = true;
		for (const frame of tab.contents.frames()) {
			try {
				if ((await runScript(frame, SCRUB_SCRIPT)) === true) clean = false;
			} catch (error) {
				// A frame that is gone holds nothing; one that does not answer may still hold it.
				if (error instanceof ScriptTimeout) clean = false;
			}
		}
		return clean;
	};

	const holdsSecret = async (tab: SignInTab): Promise<boolean> => {
		if (!tabAlive(tab)) return false;
		for (const frame of tab.contents.frames()) {
			try {
				if ((await runScript(frame, HOLDS_SECRET_SCRIPT)) === true) return true;
			} catch (error) {
				// A frame that is gone holds nothing; one that does not answer may still hold it.
				if (error instanceof ScriptTimeout) return true;
			}
		}
		return false;
	};

	/**
	 * After a fill the tab stays sealed until the page has moved on or no field
	 * holds text. The check is finished before the agent hears the outcome, so its
	 * next snapshot is not refused for no reason. Resolves once the check is done;
	 * if a field still holds text the seal stays until the page navigates.
	 */
	const releaseSealAfterFill = async (tab: SignInTab): Promise<void> => {
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			stopNav();
			stopDestroyed();
			tab.unseal();
		};
		const stopNav = tab.contents.onNavigation(release);
		const stopDestroyed = tab.contents.onDestroyed(release);
		try {
			if (!(await holdsSecret(tab))) release();
		} catch {
			// Stay sealed until the page moves on.
		}
	};

	const settle = (entry: Pending, outcome: BrowserSignInOutcome, reason?: string): void => {
		if (entry.finished) return;
		entry.finished = true;
		dispose(entry);
		pending.delete(entry.id);
		if (bySession.get(entry.request.sessionId) === entry.id) bySession.delete(entry.request.sessionId);
		publish();
		const deliver = (): void => {
			// An outcome nobody is waiting for (the owner answered between two polls of the
			// agent's command, or the call was aborted) is kept for the next call.
			if (!(entry.waiters && entry.waiters > 0) && REMEMBERED_OUTCOMES.has(outcome)) {
				lastResults.set(entry.request.sessionId, {
					tabId: entry.tab.tabId,
					contentsId: entry.tab.contents.id,
					origin: entry.origin,
					outcome,
					...(reason ? { reason } : {}),
					at: now(),
				});
			}
			entry.finish(outcome, reason);
		};
		if (entry.filled) void releaseSealAfterFill(entry.tab).finally(deliver);
		else {
			entry.tab.unseal();
			deliver();
		}
	};

	const addNotice = (
		sessionId: string,
		host: string,
		kind: BrowserSignInState["notices"][number]["kind"] = "signed_in",
		preview?: { title: string; image: string },
	): void => {
		// Only the latest sign-in per site is kept: a new one replaces the lines and the page card
		// of the earlier one. The code line belongs to the sign-in that is still going on.
		const kept = kind === "code_entered" ? notices : notices.filter((notice) => !(notice.sessionId === sessionId && notice.host === host));
		notices = [...kept, { id: randomUUID(), sessionId, host, at: now(), kind, ...(preview ? { preview } : {}) }].slice(-MAX_NOTICES);
	};

	/** A small picture of the page, only when nothing on it holds a password or a code. */
	const makePreview = async (tab: SignInTab): Promise<{ title: string; image: string } | undefined> => {
		if (!tab.contents.capture || !tabAlive(tab) || (await holdsSecret(tab))) return undefined;
		const origin = topOrigin(tab);
		const seen = origin ? await inspectPage(tab, origin) : [];
		if (seen.some((item) => item.inspection.password > 0 || item.inspection.code > 0)) return undefined;
		try {
			const picture = await tab.contents.capture();
			return picture ? { title: picture.title.slice(0, 120), image: picture.image } : undefined;
		} catch {
			return undefined;
		}
	};

	// -- typing -----------------------------------------------------------------

	const submitPage = async (entry: Target, frame: SignInFrame): Promise<void> => {
		const submitRef = entry.request.refs?.submit;
		if (submitRef && entry.request.hooks) {
			await entry.request.hooks.clickRef(submitRef);
			return;
		}
		// The form's own submit button runs the page's validation and handlers; a typed
		// Enter did not reach every page. Checked again right before, never with a secret.
		if (!pageStillMatches(entry) || !sameOrigin(frame.url, entry.origin)) return;
		let submitted = false;
		try {
			submitted = (await runScript(frame, SUBMIT_SCRIPT)) === "submitted";
		} catch {
			submitted = false;
		}
		if (!submitted && pageStillMatches(entry)) entry.tab.contents.pressEnter();
	};

	/** Focuses a field of a role in this frame (or the one an agent ref names) and types into it. */
	const typeInto = async (entry: Target, frame: SignInFrame, role: FieldRole, text: string): Promise<boolean> => {
		if (!pageStillMatches(entry) || !sameOrigin(frame.url, entry.origin)) return false;
		const ref = role === "user" ? entry.request.refs?.user : role === "password" ? entry.request.refs?.password : undefined;
		let focused: boolean;
		if (ref && entry.request.hooks) {
			await entry.request.hooks.focusRef(ref);
			focused = await focusActive(entry, role);
		} else {
			try {
				focused = (await runScript(frame, focusFieldScript(role))) === true;
			} catch {
				focused = false;
			}
		}
		// Focus work is asynchronous: the page may have moved while it ran.
		if (!focused || !pageStillMatches(entry) || !sameOrigin(frame.url, entry.origin)) return false;
		// The page can still move between this check and the typing; the field was focused
		// a moment ago in a frame of this origin, and nothing is typed into any other.
		await entry.tab.contents.insertText(text);
		entry.filled = true;
		return true;
	};

	/** After an agent ref focused something: only a field of the right kind in a same-origin frame counts. */
	const focusActive = async (entry: Target, role: FieldRole): Promise<boolean> => {
		const script = `(() => {
  const field = document.activeElement;
  if (!document.hasFocus()) return false;
  if (!field || field.tagName !== 'INPUT') return false;
  const type = (field.getAttribute('type') || 'text').toLowerCase();
  const role = ${JSON.stringify(role)};
  const ok = role === 'password' ? type === 'password' : role === 'code' ? type !== 'password' : ['text', 'email', 'tel'].includes(type);
  if (!ok) return false;
  field.select();
  (window.__aoSignIn = window.__aoSignIn || []).push(field);
  return true;
})()`;
		for (const frame of entry.tab.contents.frames()) {
			if (!sameOrigin(frame.url, entry.origin)) continue;
			try {
				if ((await runScript(frame, script)) === true) return true;
			} catch {
				// Try the next frame.
			}
		}
		return false;
	};

	type Observed = "signed_in" | "wrong_password" | "needs_code" | "needs_browser";

	/** Reports what the page shows after a submit. Never submits again. */
	const observeResult = async (entry: Target, navigatedRef: { value: boolean }): Promise<Observed> => {
		const submittedAt = now();
		const deadline = submittedAt + RESULT_TIMEOUT_MS;
		while (now() < deadline) {
			await sleep(RESULT_POLL_MS);
			if (!tabAlive(entry.tab)) return "needs_browser";
			const origin = topOrigin(entry.tab);
			const seen = origin ? await inspectPage(entry.tab, origin) : [];
			const loading = entry.tab.contents.isLoading();
			// Another site (an identity provider, say) with its own form is not this site's answer:
			// no wrong password, no failure, no change to saved logins.
			if (origin !== entry.origin && seen.some((item) => item.inspection.password > 0 || item.inspection.code > 0 || item.inspection.captcha)) {
				return "needs_browser";
			}
			if (seen.some((item) => item.inspection.captcha)) return "needs_browser";
			if (seen.some((item) => item.inspection.code > 0)) return "needs_code";
			const password = seen.some((item) => item.inspection.password > 0);
			const elapsed = now() - submittedAt;
			if (password) {
				if (!loading && elapsed > WRONG_PASSWORD_SETTLE_MS) return "wrong_password";
				continue;
			}
			if (!loading && (navigatedRef.value || elapsed > SIGNED_IN_SETTLE_MS)) return "signed_in";
		}
		return "needs_browser";
	};

	/** Types the account and password, submits once, and reports what happened. */
	const fillAndSubmit = async (
		entry: Pending,
		account: string,
		password: string,
	): Promise<{ outcome: Observed; reason?: string }> => {
		const navigated = { value: false };
		const stop = entry.tab.contents.onNavigation(() => {
			navigated.value = true;
		});
		try {
			for (let step = 0; step < 3; step += 1) {
				if (!pageStillMatches(entry)) return { outcome: "needs_browser", reason: "page_changed" };
				const seen = await inspectPage(entry.tab, entry.origin);
				if (seen.some((item) => item.inspection.captcha)) return { outcome: "needs_browser", reason: "captcha" };
				const withPassword = seen.find((item) => item.inspection.password > 0);
				if (withPassword) {
					if (withPassword.inspection.getForm) return { outcome: "needs_browser", reason: "unsafe_form" };
					if (withPassword.inspection.text > 0 && account) {
						if (!(await typeInto(entry, withPassword.frame, "user", account))) return { outcome: "needs_browser", reason: "page_changed" };
					}
					if (!(await typeInto(entry, withPassword.frame, "password", password))) return { outcome: "needs_browser", reason: "page_changed" };
					if (!pageStillMatches(entry)) return { outcome: "needs_browser", reason: "page_changed" };
					await submitPage(entry, withPassword.frame);
					return { outcome: await observeResult(entry, navigated) };
				}
				const withText = seen.find((item) => item.inspection.text > 0 && item.frame.isTop);
				if (!withText || !account || step > 0) return { outcome: "needs_browser", reason: "no_password_field" };
				// A first step that asks only for the account name: type it, go on, and wait for the next page.
				if (!(await typeInto(entry, withText.frame, "user", account))) return { outcome: "needs_browser", reason: "page_changed" };
				await submitPage(entry, withText.frame);
				const until = now() + NEXT_STEP_TIMEOUT_MS;
				let next = false;
				while (now() < until) {
					await sleep(RESULT_POLL_MS);
					if (!tabAlive(entry.tab)) return { outcome: "needs_browser", reason: "tab_closed" };
					const again = topOrigin(entry.tab) === entry.origin ? await inspectPage(entry.tab, entry.origin) : [];
					if (again.some((item) => item.inspection.password > 0 || item.inspection.code > 0)) {
						next = true;
						break;
					}
				}
				if (!next) return { outcome: "needs_browser", reason: "no_password_field" };
			}
			return { outcome: "needs_browser", reason: "no_password_field" };
		} finally {
			stop();
		}
	};

	// -- card lifecycle -----------------------------------------------------------

	const toCard = (
		id: string,
		sessionId: string,
		kind: BrowserSignInCard["kind"],
		origin: string,
		host: string,
		project: { id: string; name: string } | undefined,
		accounts: BrowserSavedLogin[],
		extra: Partial<BrowserSignInCard> = {},
	): BrowserSignInCard => {
		const parsed = parseSignInOrigin(origin);
		const protectedStorage = deps.store.available();
		return {
			id,
			sessionId,
			kind,
			origin,
			host,
			lookalike: parsed?.lookalike ?? false,
			...(project ? { projectName: project.name } : {}),
			accounts: accounts.map((login) => ({ id: login.id, account: login.account })),
			account: accounts[0]?.account ?? "",
			canSave: protectedStorage,
			...(protectedStorage ? {} : { saveUnavailable: "unprotected" as const }),
			canAuto: Boolean(project) && mayAutoSignIn(host),
			createdAt: now(),
			...extra,
		};
	};

	/** A sign-in worked: save the login if the owner asked, and allow "by itself" if they ticked it. */
	const commitLogin = (
		entry: Pending,
		loginId: string | undefined,
		toSave: { account: string; password: string } | undefined,
		auto: boolean,
	): void => {
		failures.delete(failureKey(entry.origin));
		let id = loginId;
		if (toSave && deps.store.available()) {
			try {
				id = deps.store.save({ origin: entry.origin, account: toSave.account, password: toSave.password }).id;
			} catch {
				// Not saving must never undo a sign-in that worked.
			}
		}
		if (auto && id && entry.project && entry.card.canAuto) deps.store.allowAuto(id, entry.project);
	};

	/** After a typed or saved sign-in: bookkeeping, clean-up, and what the agent hears. */
	const finishAfterSubmit = async (
		entry: Pending,
		observed: Observed,
		reason: string | undefined,
		saved: { loginId?: string; typed?: { account: string; password: string }; save: boolean; auto: boolean },
		automatic: boolean,
	): Promise<void> => {
		await scrub(entry.tab);
		if (observed === "signed_in") {
			commitLogin(entry, saved.loginId, saved.typed && saved.save ? saved.typed : undefined, saved.auto);
			if (automatic) addNotice(entry.request.sessionId, entry.host);
			settle(entry, "signed_in");
			return;
		}
		if (observed === "wrong_password") {
			failures.set(failureKey(entry.origin), now());
			if (saved.loginId) deps.store.suspendAuto(saved.loginId);
			// A clean document: the typed text must not stay in this page.
			entry.tab.contents.reloadFresh();
			settle(entry, "wrong_password");
			return;
		}
		if (observed === "needs_code") {
			// The site took the details and wants a one-time code. A typed password the owner
			// wants saved waits for the code to work; nothing else is kept.
			startContext(entry, saved.typed && saved.save ? { ...saved.typed, auto: saved.auto } : undefined);
			addNotice(entry.request.sessionId, entry.host, "details_sent");
			settle(entry, "needs_code");
			return;
		}
		settle(entry, "needs_browser", reason);
	};

	const runSaved = async (entry: Pending, loginId: string, auto: boolean, automatic: boolean): Promise<void> => {
		const login = deps.store.get(loginId);
		const password = login ? deps.store.reveal(loginId, entry.origin) : null;
		if (!login || password === null) {
			settle(entry, "needs_browser", "saved_login_unavailable");
			return;
		}
		let secret: string | null = password;
		try {
			const { outcome, reason } = await fillAndSubmit(entry, login.account, secret);
			secret = null;
			await finishAfterSubmit(entry, outcome, reason, { loginId, save: false, auto }, automatic);
		} finally {
			secret = null;
		}
	};

	const runTyped = async (entry: Pending, account: string, password: string, save: boolean, auto: boolean): Promise<void> => {
		let secret: string | null = password;
		try {
			const { outcome, reason } = await fillAndSubmit(entry, account, secret);
			const typed = { account, password: secret };
			secret = null;
			await finishAfterSubmit(entry, outcome, reason, { typed, save, auto }, false);
			// finishAfterSubmit has used it; nothing keeps it.
			typed.password = "";
		} finally {
			secret = null;
		}
	};

	/** Types a one-time code into the page's code field, submits once, and reports what the page shows. */
	const enterCodeIntoPage = async (
		target: Target,
		code: string,
	): Promise<{ outcome: "signed_in" | "wrong_code" | "needs_browser"; reason?: string }> => {
		const seen = await inspectPage(target.tab, target.origin);
		const field = seen.find((item) => item.inspection.code > 0);
		if (!field || !pageStillMatches(target)) return { outcome: "needs_browser", reason: "page_changed" };
		const navigated = { value: false };
		const stop = target.tab.contents.onNavigation(() => {
			navigated.value = true;
		});
		try {
			if (!(await typeInto(target, field.frame, "code", code))) return { outcome: "needs_browser", reason: "page_changed" };
			await submitPage(target, field.frame);
			const observed = await observeResult(target, navigated);
			await scrub(target.tab);
			if (observed === "signed_in") return { outcome: "signed_in" };
			if (observed === "needs_code" || observed === "wrong_password") return { outcome: "wrong_code" };
			return { outcome: "needs_browser" };
		} finally {
			stop();
		}
	};

	const recheckAfterBrowserStep = async (entry: Pending): Promise<void> => {
		const origin = topOrigin(entry.tab);
		const seen = origin ? await inspectPage(entry.tab, origin) : [];
		const stillLogin = seen.some((item) => item.inspection.password > 0 || item.inspection.code > 0 || item.inspection.captcha);
		settle(entry, stillLogin ? "needs_browser" : "signed_in");
	};

	// -- the one-time code ----------------------------------------------------------

	const sameTab = (a: SignInTab, b: SignInTab): boolean => a.tabId === b.tabId && a.contents.id === b.contents.id;

	/** The permission and the context are over: nothing typed, nothing granted, nothing kept. */
	const dropContext = (ctx: CodeContext, outcome: BrowserSignInOutcome = "needs_browser", reason = "page_changed"): void => {
		if (contexts.get(ctx.sessionId) === ctx) contexts.delete(ctx.sessionId);
		clearTimeout(ctx.timer);
		for (const stop of ctx.disposers.splice(0)) stop();
		ctx.deferredSave = undefined;
		const entry = ctx.entry;
		ctx.entry = undefined;
		if (entry) closeCode(entry, outcome, reason, false);
	};

	/** Ends a code card. Whatever the outcome, it also ends the permission it carried. */
	const closeCode = (entry: CodeEntry, outcome: BrowserSignInOutcome, reason?: string, keepContext = true): void => {
		if (entry.finished) return;
		entry.finished = true;
		entry.grant = undefined;
		clearTimeout(entry.timer);
		codeEntries.delete(entry.id);
		if (entry.ctx.entry === entry) entry.ctx.entry = undefined;
		const result: CodeResult = { outcome, ...(reason ? { reason } : {}) };
		// The owner typed the code (or answered) while no agent call was waiting: keep what
		// happened for the agent's next call, as a password answer is kept.
		if (!(entry.waiters && entry.waiters > 0) && (outcome === "signed_in" || outcome === "wrong_code" || outcome === "declined")) {
			lastCodeResults.set(entry.ctx.sessionId, { tabId: entry.tab.tabId, contentsId: entry.tab.contents.id, result, at: now() });
		}
		entry.decision.resolve(result);
		entry.final.resolve(result);
		if (keepContext && (outcome === "signed_in" || outcome === "needs_browser")) dropContext(entry.ctx, outcome, reason);
		publish();
	};

	const startContext = (
		entry: Pick<Pending, "tab" | "origin" | "host" | "project"> & { request: { sessionId: string } },
		deferredSave?: CodeContext["deferredSave"],
	): CodeContext => {
		const sessionId = entry.request.sessionId;
		// A new code question never hears the result of an old one.
		lastCodeResults.delete(sessionId);
		const earlier = contexts.get(sessionId);
		if (earlier) dropContext(earlier, "needs_browser", "page_changed");
		const tab = entry.tab;
		const ctx: CodeContext = {
			sessionId,
			tab,
			origin: entry.origin,
			host: entry.host,
			url: tab.contents.getURL(),
			...(entry.project ? { project: entry.project } : {}),
			...(deferredSave ? { deferredSave } : {}),
			busy: false,
			disposers: [],
			timer: setTimeout(() => dropContext(ctx, "expired", "expired"), CODE_PERMISSION_MS),
		};
		ctx.timer.unref?.();
		ctx.disposers.push(
			tab.contents.onNavigation(() => {
				// Our own submit, a reload or a late event for the same address changes nothing; a new page does.
				if (ctx.busy || tab.contents.getURL() === ctx.url) {
					// A navigation starts before the address changes: look again a moment later.
					const recheck = setTimeout(() => {
						if (contexts.get(sessionId) === ctx && !ctx.busy && tabAlive(tab) && tab.contents.getURL() !== ctx.url) {
							dropContext(ctx, "needs_browser", "page_changed");
						}
					}, 300);
					recheck.unref?.();
					return;
				}
				dropContext(ctx, "needs_browser", "page_changed");
			}),
			tab.contents.onDestroyed(() => dropContext(ctx, "needs_browser", "tab_closed")),
		);
		contexts.set(sessionId, ctx);
		return ctx;
	};

	const codeContextFor = (sessionId: string, tab: SignInTab): CodeContext | undefined => {
		const ctx = contexts.get(sessionId);
		if (!ctx || !sameTab(ctx.tab, tab) || !tabAlive(tab)) return undefined;
		// Another origin, or another page of this one, is not the page the question was about.
		if (topOrigin(tab) !== ctx.origin || (!ctx.busy && tab.contents.getURL() !== ctx.url)) {
			dropContext(ctx, "needs_browser", "page_changed");
			return undefined;
		}
		return ctx;
	};

	const raceTimeout = async <T,>(promise: Promise<T>, input: { waitMs: number; signal?: AbortSignal }): Promise<T | "pending"> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<"pending">((resolve) => {
			timer = setTimeout(() => resolve("pending"), input.waitMs);
			input.signal?.addEventListener("abort", () => resolve("pending"), { once: true });
		});
		try {
			return await Promise.race([promise, timeout]);
		} finally {
			clearTimeout(timer);
		}
	};

	const answerToAgent = (result: CodeResult | "pending"): BrowserSignInResult =>
		result === "pending" ? { pending: true } : { outcome: result.outcome, ...(result.reason ? { reason: result.reason } : {}) };

	const waitCode = async (entry: CodeEntry, input: { waitMs: number; signal?: AbortSignal }): Promise<BrowserSignInResult> => {
		entry.waiters = (entry.waiters ?? 0) + 1;
		try {
			let result = await raceTimeout(entry.decision.promise, input);
			// The owner types the code: the agent hears how that went.
			if (result === "owner_types") result = await raceTimeout(entry.final.promise, input);
			// Answered just as this poll ran out: give the result now.
			if (result === "pending" && entry.finished) result = await entry.final.promise;
			return answerToAgent(result);
		} finally {
			entry.waiters = Math.max(0, (entry.waiters ?? 1) - 1);
		}
	};

	const allowGrant = (entry: CodeEntry): void => {
		const expiresAt = now() + CODE_PERMISSION_MS;
		entry.grant = { expiresAt, used: false };
		clearTimeout(entry.timer);
		entry.timer = setTimeout(() => closeCode(entry, "expired", "expired"), CODE_PERMISSION_MS);
		entry.timer.unref?.();
		entry.card = { ...entry.card, code: { ...(entry.card.code ?? { canAlways: false }), phase: "waiting", expiresAt } };
		entry.decision.resolve({ outcome: "code_allowed" });
	};

	/** Waits only for the end of the card (the owner types the code); the earlier permission answer is not repeated. */
	const waitFinal = async (entry: CodeEntry, input: { waitMs: number; signal?: AbortSignal }): Promise<BrowserSignInResult> => {
		entry.waiters = (entry.waiters ?? 0) + 1;
		try {
			let result = await raceTimeout(entry.final.promise, input);
			if (result === "pending" && entry.finished) result = await entry.final.promise;
			return answerToAgent(result);
		} finally {
			entry.waiters = Math.max(0, (entry.waiters ?? 1) - 1);
		}
	};

	/** An answer given while no call was waiting: once, for the same tab, for a minute. */
	const claimCodeResult = (sessionId: string, tab: SignInTab): BrowserSignInResult | undefined => {
		const kept = lastCodeResults.get(sessionId);
		if (!kept) return undefined;
		lastCodeResults.delete(sessionId);
		if (now() - kept.at >= RESULT_MEMORY_MS || kept.tabId !== tab.tabId || kept.contentsId !== tab.contents.id) return undefined;
		return answerToAgent(kept.result);
	};

	/** The agent asks to read the sign-in code from the owner's email. Needs the owner's answer. */
	async function requestCode(input: {
		sessionId: string;
		tab: SignInTab;
		waitMs: number;
		signal?: AbortSignal;
		/** The agent cannot read the owner's email: the owner types the code. */
		noEmail?: boolean;
	}): Promise<BrowserSignInResult> {
		const ctx = codeContextFor(input.sessionId, input.tab);
		if (!ctx) return claimCodeResult(input.sessionId, input.tab) ?? { outcome: "needs_browser", reason: "no_code_step" };
		if (ctx.entry && !ctx.entry.finished) return waitCode(ctx.entry, input);
		throttle(input.sessionId);

		const canAlways = Boolean(ctx.project) && mayAlwaysAllowCode(ctx.host);
		const always = !input.noEmail && canAlways && ctx.project !== undefined && deps.store.codeEmailAllowed(ctx.origin, ctx.project.id);
		const id = randomUUID();
		const card = toCard(id, input.sessionId, "code", ctx.origin, ctx.host, ctx.project, [], {
			canSave: false,
			canAuto: false,
			code: {
				phase: input.noEmail ? "self" : "ask",
				canAlways,
				...(input.noEmail ? { fallback: "no_email" as const } : {}),
			},
		});
		delete card.saveUnavailable;
		const entry: CodeEntry = {
			id,
			ctx,
			card,
			hidden: always,
			decision: deferred(),
			final: deferred(),
			finished: false,
			filled: false,
			busy: false,
			tab: ctx.tab,
			origin: ctx.origin,
			request: {},
			timer: setTimeout(() => closeCode(entry, "timeout"), REQUEST_LIFETIME_MS),
		};
		entry.timer.unref?.();
		ctx.entry = entry;
		codeEntries.set(id, entry);
		if (input.noEmail) entry.decision.resolve("owner_types");
		else if (always) allowGrant(entry);
		publish();
		return waitCode(entry, input);
	}

	/**
	 * The agent hands over the code it read, or says there is none. Entered only
	 * with an open permission, once, on the tab and origin the card showed.
	 */
	async function enterCode(input: {
		sessionId: string;
		tab: SignInTab;
		code?: string;
		notFound?: boolean;
		waitMs: number;
		signal?: AbortSignal;
	}): Promise<BrowserSignInResult> {
		const ctx = codeContextFor(input.sessionId, input.tab);
		const entry = ctx?.entry;
		if (!ctx || !entry || entry.finished) {
			// The owner may have typed the code between two polls of the agent's command.
			return (input.notFound ? claimCodeResult(input.sessionId, input.tab) : undefined) ?? { outcome: "no_permission" };
		}
		if (input.notFound) {
			// The card is already the owner's field (an earlier call turned it, or the owner chose
			// to type): this call only waits for what the owner does.
			if (entry.card.code?.phase === "self") return waitFinal(entry, input);
			// No email access, or no code in it: the card turns into the field for the owner.
			if (!entry.grant) return { outcome: "no_permission" };
			entry.grant = undefined;
			entry.hidden = false;
			entry.card = { ...entry.card, code: { ...(entry.card.code ?? { canAlways: false }), phase: "self", fallback: "no_code" } };
			delete entry.card.code!.expiresAt;
			entry.card.createdAt = now();
			publish();
			return waitFinal(entry, input);
		}
		const grant = entry.grant;
		if (!grant || grant.used) return { outcome: "no_permission" };
		if (now() > grant.expiresAt) {
			closeCode(entry, "expired", "expired");
			return { outcome: "expired" };
		}
		const code = typeof input.code === "string" ? input.code.trim() : "";
		if (!CODE_PATTERN.test(code)) return { outcome: "needs_browser", reason: "invalid_code" };
		if (entry.busy || !pageStillMatches(entry)) {
			closeCode(entry, "needs_browser", "page_changed");
			return { outcome: "needs_browser", reason: "page_changed" };
		}
		// Once per permission: used before anything is typed.
		grant.used = true;
		entry.busy = true;
		ctx.busy = true;
		// This call hears the result itself: it is not kept for a later call.
		entry.waiters = (entry.waiters ?? 0) + 1;
		try {
			const result = await enterCodeIntoPage(entry, code).catch(() => ({ outcome: "needs_browser" as const, reason: "failed" }));
			return await finishCode(entry, result);
		} finally {
			ctx.busy = false;
			entry.waiters = Math.max(0, (entry.waiters ?? 1) - 1);
		}
	}

	/** What happened after a code was typed, by the agent or by the owner. */
	async function finishCode(
		entry: CodeEntry,
		result: { outcome: "signed_in" | "wrong_code" | "needs_browser"; reason?: string },
	): Promise<BrowserSignInResult> {
		const ctx = entry.ctx;
		if (result.outcome === "signed_in") {
			const save = ctx.deferredSave;
			failures.delete(failureKey(ctx.origin));
			if (save && deps.store.available()) {
				try {
					const login = deps.store.save({ origin: ctx.origin, account: save.account, password: save.password });
					if (save.auto && ctx.project && mayAutoSignIn(ctx.host)) deps.store.allowAuto(login.id, ctx.project);
				} catch {
					// Not saving must never undo a sign-in that worked.
				}
			}
			ctx.deferredSave = undefined;
			const preview = await makePreview(entry.tab);
			addNotice(ctx.sessionId, ctx.host, "code_entered", preview);
			closeCode(entry, "signed_in");
			return { outcome: "signed_in" };
		}
		if (result.outcome === "wrong_code") {
			// The site may have answered on a slightly different address (an error query): still this code page.
			if (topOrigin(entry.tab) === entry.ctx.origin) entry.ctx.url = entry.tab.contents.getURL();
			if (entry.card.code?.phase === "self" && !entry.finished) {
				// The owner typed it: the card stays for another try.
				entry.busy = false;
				entry.card = { ...entry.card, error: "wrong_code", createdAt: now() };
				publish();
				return { outcome: "wrong_code" };
			}
			closeCode(entry, "wrong_code");
			return { outcome: "wrong_code" };
		}
		closeCode(entry, "needs_browser", result.reason);
		return { outcome: "needs_browser", ...(result.reason ? { reason: result.reason } : {}) };
	}

	async function answerCode(entry: CodeEntry, input: BrowserSignInAnswer): Promise<void> {
		if (entry.finished || entry.busy) return;
		if (input.action !== "decline" && now() - entry.card.createdAt < MIN_ANSWER_AGE_MS) return;
		if (input.action !== "decline" && deps.ownerPresent && !deps.ownerPresent()) return;
		const phase = entry.card.code?.phase;
		switch (input.action) {
			case "decline":
				closeCode(entry, "declined");
				return;
			case "open-browser":
				deps.openBrowserPanel(entry.ctx.sessionId);
				return;
			case "code-allow": {
				if (phase !== "ask" || !pageStillMatches(entry)) return;
				if (input.always === true && entry.card.code?.canAlways && entry.ctx.project) {
					deps.store.allowCodeEmail(entry.origin, entry.ctx.project);
				}
				allowGrant(entry);
				publish();
				return;
			}
			case "code-self": {
				if (phase !== "ask" && phase !== "waiting") return;
				entry.grant = undefined;
				entry.card = { ...entry.card, createdAt: now(), code: { ...(entry.card.code ?? { canAlways: false }), phase: "self" } };
				delete entry.card.code!.expiresAt;
				entry.decision.resolve("owner_types");
				publish();
				return;
			}
			case "code": {
				if (phase !== "self") return;
				const code = typeof input.code === "string" ? input.code.trim() : "";
				if (!CODE_PATTERN.test(code) || code.length > MAX_CODE_LENGTH) return;
				if (!pageStillMatches(entry)) {
					closeCode(entry, "needs_browser", "page_changed");
					return;
				}
				entry.busy = true;
				entry.ctx.busy = true;
				try {
					const result = await enterCodeIntoPage(entry, code).catch(() => ({ outcome: "needs_browser" as const, reason: "failed" }));
					await finishCode(entry, result);
				} finally {
					entry.ctx.busy = false;
				}
				return;
			}
			default:
				return;
		}
	}

	// -- the QR code --------------------------------------------------------------------
	//
	// The picture is read inside the page's own frame (see browser-signin-qr.ts), so it
	// works while the Browser panel is hidden. Only the top page and frames of the exact
	// origin the card shows are read. The picture goes to Ayo's own window in the card
	// state and nowhere else: not to the agent, a log, a file or the daemon. While the
	// card is open the tab stays sealed, as for a password.

	/** Reads the code(s) the page shows now. Other origins are never entered. */
	const scanQrPage = async (
		tab: SignInTab,
		origin: string,
		cache?: QrDecodeCache,
		budget?: DecodeBudget,
	): Promise<{ reading: QrReading | null; token?: string; failed: boolean; skipped: boolean }> => {
		const refusedBefore = budget?.refusals ?? 0;
		let failed = false;
		let token: string | undefined;
		let current: QrReading | null = null;
		let expired: QrReading | null = null;
		for (const frame of tab.contents.frames()) {
			if (!sameOrigin(frame.url, origin)) continue;
			let raw: unknown;
			try {
				raw = await runScript(frame, QR_SCAN_SCRIPT);
			} catch {
				failed = true;
				continue;
			}
			const scan = parseQrScan(raw);
			if (!scan) {
				failed = true;
				continue;
			}
			token = token ?? scan.token;
			for (const candidate of scan.candidates) {
				const reading = readQr(candidate, cache, budget);
				if (!reading) continue;
				if (reading.expired) expired = expired ?? reading;
				else current = current ?? reading;
			}
		}
		// A picture the decode budget would not look at: the page was not seen without a code, it was not fully looked at.
		return { reading: current ?? expired, ...(token ? { token } : {}), failed, skipped: (budget?.refusals ?? 0) > refusedBefore };
	};

	/** Runs a script of the site's adapter in the top frame, but only while the page is still the one the card shows. */
	const runAdapter = async (entry: Pending, script: string): Promise<unknown> => {
		const top = entry.tab.contents.frames().find((frame) => frame.isTop && sameOrigin(frame.url, entry.origin));
		if (!top || !pageStillMatches(entry)) return undefined;
		try {
			return await runScript(top, script);
		} catch {
			return undefined;
		}
	};

	/** Whether the page offers the "link with a phone number" route this site's adapter knows. */
	const probeCodeRoute = async (tab: SignInTab, origin: string, adapter: CodeRouteAdapter | null): Promise<boolean> => {
		if (!adapter) return false;
		const top = tab.contents.frames().find((frame) => frame.isTop && sameOrigin(frame.url, origin));
		if (!top) return false;
		try {
			return (await runScript(top, adapter.scripts.offered)) === "yes";
		} catch {
			return false;
		}
	};

	/** Changes the QR part of a card. Publishes only when something changed. A key set to undefined is removed. */
	const setQr = (entry: Pending, patch: { [K in keyof BrowserSignInQr]?: BrowserSignInQr[K] | undefined }): void => {
		const before = entry.card.qr;
		if (!before) return;
		const next: Record<string, unknown> = { ...before };
		for (const [key, value] of Object.entries(patch)) {
			if (value === undefined) delete next[key];
			else next[key] = value;
		}
		// Only a small PNG picture ever reaches the card; anything else is dropped and the card says it refreshes.
		if (next.image !== undefined && !isQrImage(next.image)) {
			delete next.image;
			next.status = "refreshing";
		}
		if (JSON.stringify(next) === JSON.stringify(before)) return;
		entry.card = { ...entry.card, qr: next as BrowserSignInQr };
		publish();
	};

	type QrCardSource = Pick<Pending, "id" | "origin" | "host" | "project" | "tab"> & { sessionId: string };

	/** The QR card for a code the page shows. */
	const qrCardFor = (source: QrCardSource, reading: QrReading, passwordAvailable: boolean, codeRoute: boolean): BrowserSignInCard => {
		const card = toCard(source.id, source.sessionId, "qr", source.origin, source.host, source.project, [], {
			canSave: false,
			canAuto: false,
			qr: {
				status: reading.expired ? "refreshing" : "ready",
				...(reading.expired ? {} : { image: reading.image }),
				canRefresh: reading.refresh,
				passwordAvailable,
				sensitive: isBankOrPaymentSite(source.host),
				temporary: source.tab.profile?.().temporary === true,
				route: "scan",
				codeRoute,
			},
		});
		delete card.saveUnavailable;
		return card;
	};

	const siteCodeRoute = (origin: string): CodeRouteAdapter | null => (deps.codeRouteFor ?? codeRouteFor)(origin);

	/** At most QR_DECODES_PER_WINDOW decodes of new pictures in QR_DECODE_WINDOW_MS for one card. */
	const decodeBudget = (): DecodeBudget => {
		const stamps: number[] = [];
		return {
			refusals: 0,
			allow: () => {
				const t = now();
				while (stamps.length > 0 && t - stamps[0]! > QR_DECODE_WINDOW_MS) stamps.shift();
				if (stamps.length >= QR_DECODES_PER_WINDOW) return false;
				stamps.push(t);
				return true;
			},
		};
	};

	const qrWatchFor = (origin: string, reading: QrReading, cache: QrDecodeCache): QrWatch => ({
		looping: false,
		hash: reading.expired ? undefined : reading.hash,
		lastOkAt: now(),
		navigated: false,
		shown: true,
		adapter: siteCodeRoute(origin),
		cache,
		budget: decodeBudget(),
	});

	/** The card is a password card again (the owner chose it, or the page now asks for a password). */
	const convertToPassword = (entry: Pending, qrAvailable: boolean): void => {
		const saved = deps.store.forOrigin(entry.origin);
		const kind: BrowserSignInCard["kind"] = saved.length > 0 ? "saved" : "password";
		entry.qr = undefined;
		entry.card = toCard(entry.id, entry.request.sessionId, kind, entry.origin, entry.host, entry.project, kind === "saved" ? saved : [], {
			...(recentFailure(entry.origin) ? { error: "wrong_password" as const } : {}),
			...(qrAvailable ? { qrAvailable: true } : {}),
		});
		publish();
	};

	/** The page moved to another origin while a QR card was open. */
	const qrNewOrigin = async (entry: Pending, origin: string | null): Promise<void> => {
		const watch = entry.qr;
		if (!watch) return;
		const t = now();
		if (!origin) {
			settle(entry, "needs_browser", "page_changed");
			return;
		}
		if (entry.tab.contents.isLoading()) {
			watch.newOriginSince = watch.newOriginSince ?? t;
			if (t - watch.newOriginSince > QR_NEW_ORIGIN_WAIT_MS) settle(entry, "needs_browser", "page_changed");
			return;
		}
		const seen = await inspectPage(entry.tab, origin);
		const page = await scanQrPage(entry.tab, origin);
		if (entry.finished) return;
		// A bank often moves on to another address after the scan. Only when that page asks for nothing
		// (no code, no field, no captcha) did the sign-in work.
		const asks = page.reading !== null || seen.some((item) => item.inspection.password > 0 || item.inspection.code > 0 || item.inspection.captcha);
		if (!asks && watch.shown) {
			addNotice(entry.request.sessionId, entry.host);
			settle(entry, "signed_in");
		} else {
			settle(entry, "needs_browser", "page_changed");
		}
	};

	/** One look at the page for an open QR card. */
	const qrTick = async (entry: Pending): Promise<void> => {
		const watch = entry.qr;
		if (!watch || entry.finished || entry.card.kind !== "qr") return;
		const tab = entry.tab;
		if (!tabAlive(tab)) {
			settle(entry, "needs_browser", "tab_closed");
			return;
		}
		const origin = topOrigin(tab);
		if (origin !== entry.origin) {
			await qrNewOrigin(entry, origin);
			return;
		}
		watch.newOriginSince = undefined;
		const checked = await inspectPageChecked(tab, entry.origin);
		const page = await scanQrPage(tab, entry.origin, watch.cache, watch.budget);
		// The owner answered, or the page moved, while the scripts ran.
		if (entry.finished || entry.card.kind !== "qr" || entry.busy || topOrigin(tab) !== entry.origin) return;
		const t = now();
		const qr = entry.card.qr;
		if (!qr) return;
		// Pictures were left unread to save work and nothing else was read: this is not "no code", look again next time.
		if (page.skipped && !page.reading && !page.token) return;
		if (checked.failed && page.failed && checked.found.length === 0 && !page.reading) {
			// The page does not answer: a picture is never kept on the card for long without a look at the page.
			if (t - watch.lastOkAt > QR_STALE_MS && qr.image) {
				watch.hash = undefined;
				setQr(entry, { status: "refreshing", image: undefined });
			}
			return;
		}
		watch.lastOkAt = t;
		const seen = checked.found;
		const passwordAvailable = seen.some((item) => item.inspection.password > 0);
		const hasCode = seen.some((item) => item.inspection.code > 0);
		const captcha = seen.some((item) => item.inspection.captcha);
		let route = qr.route;

		if (route === "code" && watch.adapter) {
			// The owner types the code the page shows into the app on the phone.
			const code = parsePairingCode(await runAdapter(entry, watch.adapter.scripts.readCode));
			if (entry.finished || entry.card.kind !== "qr") return;
			if (code) {
				watch.goneSince = undefined;
				setQr(entry, { status: "ready", pairingCode: code, image: undefined, pageCode: undefined, canRefresh: false, passwordAvailable });
				return;
			}
			route = page.reading ? "scan" : "code";
		}

		const reading = page.reading;
		if (reading) {
			watch.goneSince = undefined;
			watch.shown = true;
			// An expired code is never shown: the card says the code is being refreshed.
			watch.hash = reading.expired ? undefined : reading.hash;
			const codeRoute = route === "scan" || route === "phone" ? await probeCodeRoute(tab, entry.origin, watch.adapter) : qr.codeRoute;
			if (entry.finished || entry.card.kind !== "qr") return;
			setQr(entry, {
				status: reading.expired ? "refreshing" : "ready",
				image: reading.expired ? undefined : reading.image,
				canRefresh: reading.refresh,
				pageCode: undefined,
				pairingCode: undefined,
				passwordAvailable,
				codeRoute,
				route,
			});
			return;
		}

		// No code on the page.
		if (captcha) {
			settle(entry, "needs_browser", "captcha");
			return;
		}
		if (hasCode) {
			// After the scan the page asks for a one-time code: the same step as after a password.
			startContext(entry);
			addNotice(entry.request.sessionId, entry.host, "details_sent");
			settle(entry, "needs_code");
			return;
		}
		if (passwordAvailable) {
			convertToPassword(entry, false);
			return;
		}
		watch.hash = undefined;
		if (page.token) {
			// The code was taken and the page waits for a step on the phone, with a short code to compare.
			// The card stays open however long that takes.
			watch.goneSince = undefined;
			setQr(entry, { status: "confirm", image: undefined, pairingCode: undefined, pageCode: page.token, canRefresh: false, passwordAvailable, route });
			return;
		}
		// On the phone-number or code route (or after one failed) the code is gone from the page because the
		// owner chose another way, so "nothing readable" alone does not mean the sign-in worked.
		// - The page moved on after the route started: as on the scan route.
		// - A code was shown and the page no longer has any login control (the owner typed the code on the
		//   phone and the page went on to the chats, in place): signed in, after the normal settle time.
		// - Anything else (no code ever shown, or the login screen is still there): the card stays and says
		//   that this did not work.
		if ((route !== "scan" || qr.routeError) && !watch.navigated) {
			let wentOn = false;
			if (route === "code" && watch.adapter && !qr.routeError) {
				const login = await runAdapter(entry, watch.adapter.scripts.loginScreen);
				if (entry.finished || entry.card.kind !== "qr" || entry.busy) return;
				wentOn = login === "no" && !tab.contents.isLoading();
			}
			if (!wentOn) {
				watch.goneSince = undefined;
				if (route === "code") setQr(entry, { route: "phone", routeError: "failed", status: "ready", image: undefined, pairingCode: undefined, pageCode: undefined, canRefresh: false, passwordAvailable });
				return;
			}
		}
		if (tab.contents.isLoading()) watch.goneSince = t;
		else watch.goneSince = watch.goneSince ?? t;
		setQr(entry, { status: "refreshing", image: undefined, pairingCode: undefined, pageCode: undefined, canRefresh: false, passwordAvailable, route });
		const settleMs = watch.navigated ? QR_GONE_NAVIGATED_SETTLE_MS : QR_GONE_SETTLE_MS;
		if (watch.shown && t - watch.goneSince >= settleMs) {
			addNotice(entry.request.sessionId, entry.host);
			settle(entry, "signed_in");
		}
	};

	/** Looks at the page every moment while the card is a QR card. */
	const watchQr = async (entry: Pending): Promise<void> => {
		const watch = entry.qr;
		if (!watch || watch.looping) return;
		watch.looping = true;
		try {
			while (!entry.finished && entry.qr === watch && entry.card.kind === "qr") {
				await sleep(QR_POLL_MS);
				if (entry.finished || entry.qr !== watch || entry.card.kind !== "qr") break;
				if (entry.busy) continue;
				await qrTick(entry).catch(() => undefined);
			}
		} finally {
			watch.looping = false;
		}
	};

	/** Presses the page's own button for a new code. */
	const refreshQr = async (entry: Pending): Promise<void> => {
		if (!pageStillMatches(entry)) return;
		for (const frame of entry.tab.contents.frames()) {
			if (!sameOrigin(frame.url, entry.origin)) continue;
			try {
				if ((await runScript(frame, QR_REFRESH_SCRIPT)) === "pressed") return;
			} catch {
				// Try the next frame.
			}
		}
	};

	/**
	 * "Use a code instead": the site's adapter presses the page's own controls, the number
	 * the owner typed goes into the page's field like a password does (never part of a
	 * script), and the code the page then shows is put on the card. The number is not kept.
	 */
	const runPhoneRoute = async (entry: Pending, phone: string): Promise<void> => {
		const watch = entry.qr;
		const adapter = watch?.adapter;
		if (!watch || !adapter) return;
		entry.busy = true;
		watch.phoneRunning = true;
		setQr(entry, { phoneWorking: true, routeError: undefined });
		// Pressing the page's own button may move or redraw the page: only a move after this counts as the page moving on.
		watch.navigated = false;
		let typed = false;
		try {
			if (!pageStillMatches(entry)) {
				settle(entry, "needs_browser", "page_changed");
				return;
			}
			if ((await runAdapter(entry, adapter.scripts.start)) === "pressed") await sleep(300);
			let focused = false;
			const until = now() + QR_PHONE_STEP_TIMEOUT_MS;
			while (now() < until && pageStillMatches(entry)) {
				if ((await runAdapter(entry, adapter.scripts.focusPhone)) === "focused") {
					focused = true;
					break;
				}
				await sleep(250);
			}
			if (entry.finished) return;
			if (!focused || !pageStillMatches(entry)) {
				setQr(entry, { route: "phone", routeError: "failed" });
				return;
			}
			typed = true;
			// Marked before the typing, so a "Not now" at this moment still clears the field before the tab opens up.
			entry.filled = true;
			await entry.tab.contents.insertText(phone);
			// The owner said "Not now" meanwhile: nothing more is pressed.
			if (!pageStillMatches(entry)) return;
			if ((await runAdapter(entry, adapter.scripts.next)) !== "pressed" && pageStillMatches(entry)) entry.tab.contents.pressEnter();
			const deadline = now() + QR_PAIRING_CODE_TIMEOUT_MS;
			let code: string | undefined;
			while (now() < deadline && pageStillMatches(entry)) {
				await sleep(500);
				code = parsePairingCode(await runAdapter(entry, adapter.scripts.readCode));
				if (code) break;
			}
			if (entry.finished) return;
			if (code) {
				watch.goneSince = undefined;
				setQr(entry, { route: "code", pairingCode: code, status: "ready", image: undefined, routeError: undefined });
			} else {
				setQr(entry, { route: "phone", routeError: "failed" });
			}
		} catch {
			if (!entry.finished) setQr(entry, { route: "phone", routeError: "failed" });
		} finally {
			// The number is gone from the page, whatever happened.
			if (typed) await scrub(entry.tab).catch(() => undefined);
			watch.phoneRunning = false;
			if (!entry.finished) setQr(entry, { phoneWorking: undefined });
			entry.busy = false;
		}
	};

	// -- public -----------------------------------------------------------------

	const wait = async (entry: Pending, request: BrowserSignInRequest): Promise<BrowserSignInResult> => {
		const timeout = new Promise<"pending">((resolve) => {
			const timer = setTimeout(() => resolve("pending"), request.waitMs);
			request.signal?.addEventListener("abort", () => {
				clearTimeout(timer);
				resolve("pending");
			}, { once: true });
			void entry.result.finally(() => clearTimeout(timer));
		});
		entry.waiters = (entry.waiters ?? 0) + 1;
		try {
			let first = await Promise.race([entry.result, timeout]);
			// The card was answered just as this poll ran out: give the result now, not the next call.
			if (first === "pending" && entry.finished) first = await entry.result;
			if (first === "pending") return { pending: true };
			return { outcome: first.outcome, ...(first.reason ? { reason: first.reason } : {}) };
		} finally {
			entry.waiters = Math.max(0, (entry.waiters ?? 1) - 1);
		}
	};

	async function request(input: BrowserSignInRequest): Promise<BrowserSignInResult> {
		const existingId = bySession.get(input.sessionId);
		const existing = existingId ? pending.get(existingId) : undefined;
		const remembered = lastResults.get(input.sessionId);
		if (remembered) {
			lastResults.delete(input.sessionId);
			if (
				!existing &&
				now() - remembered.at < RESULT_MEMORY_MS &&
				remembered.tabId === input.tab.tabId &&
				remembered.contentsId === input.tab.contents.id &&
				(remembered.outcome === "signed_in" || topOrigin(input.tab) === remembered.origin)
			) {
				return { outcome: remembered.outcome, ...(remembered.reason ? { reason: remembered.reason } : {}) };
			}
		}
		if (existing && existing.tab.tabId === input.tab.tabId && existing.tab.contents.id === input.tab.contents.id && pageStillMatches(existing)) {
			// The agent's command is polling: the same card, no second one.
			return wait(existing, input);
		}
		if (existing) settle(existing, "needs_browser", "page_changed");
		throttle(input.sessionId);

		const contents = input.tab.contents;
		const parsed = parseSignInOrigin(contents.getURL());
		if (!parsed) return { outcome: "needs_browser", reason: "unsupported_page" };
		const { origin, host } = parsed;

		await waitForLoad(input.tab);
		const checked = await inspectPageChecked(input.tab, origin);
		const seen = checked.found;
		if (!tabAlive(input.tab) || topOrigin(input.tab) !== origin) return { outcome: "needs_browser", reason: "page_changed" };
		if (seen.length === 0 && checked.failed) return { outcome: "needs_browser", reason: "page_script_failed" };
		const hasPassword = seen.some((item) => item.inspection.password > 0);
		const hasCode = seen.some((item) => item.inspection.code > 0);
		const hasText = seen.some((item) => item.inspection.text > 0 && item.frame.isTop);
		const captcha = seen.some((item) => item.inspection.captcha);
		const unsafeForm = seen.some((item) => item.inspection.password > 0 && item.inspection.getForm);
		// A QR code the page itself shows, read inside the page: a real code, from the top page or a same-origin frame.
		const qrCache: QrDecodeCache = new Map();
		const qrPage = hasCode && !hasPassword && !captcha ? { reading: null } : await scanQrPage(input.tab, origin, qrCache);
		if (!tabAlive(input.tab) || topOrigin(input.tab) !== origin) return { outcome: "needs_browser", reason: "page_changed" };
		const qrReading = qrPage.reading;
		if (!hasPassword && !hasCode && !hasText && !captcha && !qrReading) return { outcome: "needs_browser", reason: "no_login_page" };

		const project = await deps.lookupProject(input.sessionId).catch(() => undefined);
		if (hasCode && !hasPassword && !captcha) {
			// The page already asks for a code: the agent is told, and asks the owner's permission next.
			const earlier = codeContextFor(input.sessionId, input.tab);
			if (!earlier) {
				startContext({ request: input, tab: input.tab, origin, host, ...(project ? { project } : {}) });
			}
			return { outcome: "needs_code" };
		}
		const saved = deps.store.forOrigin(origin);
		const id = randomUUID();
		// A page with a code and no form to type into signs in with the code; a page with both offers the password
		// first and the code as a link.
		const qrOnly = qrReading !== null && !hasPassword && !hasText && !captcha && !unsafeForm;
		const kind: BrowserSignInCard["kind"] = captcha || unsafeForm ? "browser" : qrOnly ? "qr" : saved.length > 0 ? "saved" : "password";
		const failed = kind !== "qr" && recentFailure(origin);
		const qrCodeRoute = kind === "qr" ? await probeCodeRoute(input.tab, origin, siteCodeRoute(origin)) : false;
		if (!tabAlive(input.tab) || topOrigin(input.tab) !== origin) return { outcome: "needs_browser", reason: "page_changed" };

		let finish!: Pending["finish"];
		const result = new Promise<{ outcome: BrowserSignInOutcome; reason?: string }>((resolve) => {
			finish = (outcome, reason) => resolve({ outcome, ...(reason ? { reason } : {}) });
		});
		const entry: Pending = {
			id,
			card:
				kind === "qr" && qrReading
					? qrCardFor({ id, sessionId: input.sessionId, origin, host, project, tab: input.tab }, qrReading, false, qrCodeRoute)
					: toCard(id, input.sessionId, kind, origin, host, project, kind === "saved" ? saved : [], {
							...(failed ? { error: "wrong_password" as const } : {}),
							// The page also shows a code: the password card offers it as a link.
							...(qrReading && (kind === "password" || kind === "saved") ? { qrAvailable: true } : {}),
						}),
			...(kind === "qr" && qrReading ? { qr: qrWatchFor(origin, qrReading, qrCache) } : {}),
			request: input,
			tab: input.tab,
			origin,
			host,
			project,
			result,
			finish,
			finished: false,
			filled: false,
			busy: false,
			disposers: [],
			timer: setTimeout(() => settle(entry, "timeout"), REQUEST_LIFETIME_MS),
		};
		entry.timer.unref?.();
		// Until the card is answered nothing may read this page back.
		input.tab.seal();
		entry.disposers.push(
			contents.onNavigation(() => {
				// A QR card follows the page: a code that is replaced, or a page that moves on after the scan, is its normal course.
				if (entry.card.kind === "qr" && entry.qr) {
					entry.qr.navigated = true;
					return;
				}
				// A navigation while the card is open: the card describes a page that is gone.
				if (!entry.filled && !entry.busy) settle(entry, "needs_browser", "page_changed");
			}),
			contents.onDestroyed(() => settle(entry, "needs_browser", "tab_closed")),
		);
		pending.set(id, entry);
		bySession.set(input.sessionId, id);

		// By itself: only on the exact origin, only in a project that still exists,
		// only on a site that is not a payment or password manager site, and never
		// right after a wrong password.
		const autoLogin =
			kind === "saved" && !failed && project && mayAutoSignIn(host)
				? saved.filter((login) => deps.store.autoAllowed(login.id, project.id))
				: [];
		if (autoLogin.length === 1 && autoLogin[0]) {
			entry.busy = true;
			void runSaved(entry, autoLogin[0].id, true, true).catch(() => settle(entry, "needs_browser", "failed"));
			return wait(entry, input);
		}
		publish();
		if (kind === "qr") void watchQr(entry);
		return wait(entry, input);
	}

	/**
	 * An answer from Ayo's own window. The caller has already checked the sender. Says whether it was taken: false only when it came
	 * too soon after the card appeared or Ayo's window is not in front, so the card can ask
	 * the owner to try again. Every other no-op (a card that is gone, one that is busy) is
	 * not something the owner can fix and counts as taken.
	 */
	async function answer(input: BrowserSignInAnswer): Promise<boolean> {
		const id = typeof input?.id === "string" ? input.id : undefined;
		const code = id ? codeEntries.get(id) : undefined;
		const typed = id ? pending.get(id) : undefined;
		const card =
			code && !code.finished && !code.busy
				? code.card
				: typed && !typed.finished && !typed.busy && (typed.card.kind === "password" || typed.card.kind === "saved" || typed.card.kind === "qr")
					? typed.card
					: undefined;
		if (card && input.action !== "decline") {
			const tooSoon = now() - card.createdAt < MIN_ANSWER_AGE_MS;
			const away = deps.ownerPresent ? !deps.ownerPresent() : false;
			if (tooSoon || away) return false;
		}
		await applyAnswer(input);
		return true;
	}

	async function applyAnswer(input: BrowserSignInAnswer): Promise<void> {
		const codeEntry = typeof input?.id === "string" ? codeEntries.get(input.id) : undefined;
		if (codeEntry) {
			await answerCode(codeEntry, input);
			return;
		}
		const entry = typeof input?.id === "string" ? pending.get(input.id) : undefined;
		if (!entry || entry.finished) return;
		// "Not now" is always taken, also while the phone-number route runs, so the owner is never stuck.
		if (entry.busy && !(entry.qr?.phoneRunning && input.action === "decline")) return;
		if (entry.card.kind === "password" || entry.card.kind === "saved" || entry.card.kind === "qr") {
			if (input.action !== "decline" && now() - entry.card.createdAt < MIN_ANSWER_AGE_MS) return;
			if (input.action !== "decline" && deps.ownerPresent && !deps.ownerPresent()) return;
		}
		switch (input.action) {
			case "decline":
				settle(entry, "declined");
				return;
			case "open-browser":
				deps.openBrowserPanel(entry.request.sessionId);
				return;
			case "done":
				if (entry.card.kind !== "browser") return;
				entry.busy = true;
				await recheckAfterBrowserStep(entry);
				return;
			case "use-qr": {
				// A password card whose page also shows a code: the code is looked at again, now.
				if ((entry.card.kind !== "password" && entry.card.kind !== "saved") || !entry.card.qrAvailable || !pageStillMatches(entry)) return;
				entry.busy = true;
				try {
					const cache: QrDecodeCache = new Map();
					const page = await scanQrPage(entry.tab, entry.origin, cache);
					if (entry.finished || !pageStillMatches(entry)) return;
					if (!page.reading) {
						entry.card = { ...entry.card, qrAvailable: false };
						publish();
						return;
					}
					const seen = await inspectPage(entry.tab, entry.origin);
					const codeRoute = await probeCodeRoute(entry.tab, entry.origin, siteCodeRoute(entry.origin));
					const source = { id: entry.id, sessionId: entry.request.sessionId, origin: entry.origin, host: entry.host, project: entry.project, tab: entry.tab };
					entry.card = qrCardFor(source, page.reading, seen.some((item) => item.inspection.password > 0), codeRoute);
					entry.qr = qrWatchFor(entry.origin, page.reading, cache);
					publish();
				} finally {
					entry.busy = false;
				}
				void watchQr(entry);
				return;
			}
			case "use-password": {
				if (entry.card.kind !== "qr" || !entry.card.qr?.passwordAvailable || !pageStillMatches(entry)) return;
				const seen = await inspectPage(entry.tab, entry.origin);
				if (entry.finished || entry.card.kind !== "qr") return;
				if (!seen.some((item) => item.inspection.password > 0)) {
					setQr(entry, { passwordAvailable: false });
					return;
				}
				convertToPassword(entry, true);
				return;
			}
			case "qr-refresh":
				if (entry.card.kind !== "qr") return;
				await refreshQr(entry);
				return;
			case "qr-use-code":
				if (entry.card.kind !== "qr" || !entry.card.qr?.codeRoute || entry.card.qr.route !== "scan") return;
				setQr(entry, { route: "phone", routeError: undefined });
				return;
			case "qr-scan": {
				if (entry.card.kind !== "qr" || !entry.card.qr || entry.card.qr.route === "scan") return;
				// From the code the page showed, the page's own link goes back to its picture.
				if (entry.card.qr.route === "code" && entry.qr?.adapter) await runAdapter(entry, entry.qr.adapter.scripts.back);
				setQr(entry, { route: "scan", pairingCode: undefined, routeError: undefined });
				return;
			}
			case "qr-phone": {
				if (entry.card.kind !== "qr" || entry.card.qr?.route !== "phone") return;
				const phone = parsePhone(input.phone);
				if (!phone) return;
				// Not awaited: the answer returns at once, so "Not now" and Escape stay possible while it runs.
				void runPhoneRoute(entry, phone);
				return;
			}
			case "choose-profile":
				// The owner picks a named profile in the Browser panel, where the tab keeps its page;
				// the agent hears that the card ended for that reason and asks again afterwards.
				if (entry.card.kind !== "qr" || entry.card.qr?.temporary !== true) return;
				deps.openBrowserPanel(entry.request.sessionId);
				settle(entry, "needs_browser", "choose_profile");
				return;
			case "submit": {
				if (entry.card.kind !== "password" && entry.card.kind !== "saved") return;
				if (!pageStillMatches(entry)) {
					settle(entry, "needs_browser", "page_changed");
					return;
				}
				const auto = input.auto === true && entry.card.canAuto;
				if (input.loginId) {
					// Only a login saved for this exact origin; reveal() checks it again.
					if (!entry.card.accounts.some((account) => account.id === input.loginId)) return;
					entry.busy = true;
					await runSaved(entry, input.loginId, auto, false).catch(() => settle(entry, "needs_browser", "failed"));
					return;
				}
				const account = typeof input.account === "string" ? input.account.trim() : "";
				const password = typeof input.password === "string" ? input.password : "";
				if (!account || account.length > MAX_ACCOUNT_LENGTH || !password || password.length > MAX_PASSWORD_LENGTH) return;
				entry.busy = true;
				const save = input.save === true && entry.card.canSave;
				await runTyped(entry, account, password, save, auto && save).catch(() => settle(entry, "needs_browser", "failed"));
				return;
			}
			default:
				return;
		}
	}

	return {
		request,
		requestCode,
		enterCode,
		answer,
		state(): BrowserSignInState {
			const state = emptyState();
			state.cards = snapshotCards();
			state.notices = notices.map((notice) => ({ ...notice }));
			return state;
		},
		dismissNotice(id: string): void {
			// One dismiss removes the whole group of lines and the page card of that site.
			const target = notices.find((notice) => notice.id === id);
			notices = target ? notices.filter((notice) => !(notice.sessionId === target.sessionId && notice.host === target.host)) : notices;
			publish();
		},
		/** The project was deleted: no card or permission for it may live on. */
		forgetProject(projectId: string): void {
			deps.store.forgetProject(projectId);
			for (const entry of [...pending.values()]) {
				if (entry.project?.id === projectId) settle(entry, "declined");
			}
			for (const ctx of [...contexts.values()]) {
				if (ctx.project?.id === projectId) dropContext(ctx, "declined", "project_removed");
			}
		},
		/** A session ended: its card has nobody to answer to. */
		closeSession(sessionId: string): void {
			const id = bySession.get(sessionId);
			const entry = id ? pending.get(id) : undefined;
			if (entry) settle(entry, "needs_browser", "session_closed");
			const ctx = contexts.get(sessionId);
			if (ctx) dropContext(ctx, "needs_browser", "session_closed");
			notices = notices.filter((notice) => notice.sessionId !== sessionId);
		},
		dispose(): void {
			for (const entry of [...pending.values()]) settle(entry, "needs_browser", "app_closed");
			for (const ctx of [...contexts.values()]) dropContext(ctx, "needs_browser", "app_closed");
		},
	};
}

export type BrowserSignIn = ReturnType<typeof createBrowserSignIn>;
