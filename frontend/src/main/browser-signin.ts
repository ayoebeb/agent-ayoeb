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
import { randomUUID } from "node:crypto";
import type {
	BrowserSavedLogin,
	BrowserSignInAnswer,
	BrowserSignInCard,
	BrowserSignInOutcome,
	BrowserSignInState,
} from "../shared/browser-signin";
import type { BrowserLoginStore } from "./browser-login-store";
import {
	focusFieldScript,
	HOLDS_SECRET_SCRIPT,
	INSPECT_SCRIPT,
	mayAutoSignIn,
	parseInspection,
	parseSignInOrigin,
	SCRUB_SCRIPT,
	sameOrigin,
	type FieldRole,
	type FrameInspection,
} from "./browser-signin-policy";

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
};

export type SignInTab = {
	tabId: string;
	contents: SignInContents;
	/** Blocks every read path of this tab until unseal. */
	seal(): void;
	unseal(): void;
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
const MAX_PASSWORD_LENGTH = 1024;
const MAX_ACCOUNT_LENGTH = 256;
const MAX_CODE_LENGTH = 32;

type Pending = {
	id: string;
	card: BrowserSignInCard;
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
	/**
	 * A typed password the owner wants saved, held only while a one-time code is
	 * asked, so the login is saved once the whole sign-in worked. Dropped when
	 * the request ends, whatever the outcome.
	 */
	deferredSave?: { account: string; password: string; auto: boolean };
	busy: boolean;
	disposers: Array<() => void>;
	timer: ReturnType<typeof setTimeout>;
};

type Inspection = { frame: SignInFrame; inspection: FrameInspection };

function emptyState(): BrowserSignInState {
	return { cards: [], notices: [] };
}

export function createBrowserSignIn(deps: BrowserSignInDeps) {
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const pending = new Map<string, Pending>();
	const bySession = new Map<string, string>();
	const recentRequests = new Map<string, number[]>();
	// A wrong password on this exact origin and account: the next card says so, and
	// "by itself" stays off until the owner has typed a new password.
	const failures = new Map<string, number>();
	let notices: BrowserSignInState["notices"] = [];

	const publish = (): void => {
		const state = emptyState();
		for (const entry of pending.values()) state.cards.push({ ...entry.card });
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

	/** Looks at the top frame and every same-origin frame. Other origins are never entered. */
	const inspectPage = async (tab: SignInTab, origin: string): Promise<Inspection[]> => {
		const found: Inspection[] = [];
		for (const frame of tab.contents.frames()) {
			if (!sameOrigin(frame.url, origin)) continue;
			let raw: unknown;
			try {
				raw = await frame.executeJavaScript(INSPECT_SCRIPT);
			} catch {
				continue;
			}
			const inspection = parseInspection(raw);
			if (inspection) found.push({ frame, inspection });
		}
		return found;
	};

	const topOrigin = (tab: SignInTab): string | null => parseSignInOrigin(tab.contents.getURL())?.origin ?? null;

	/** The check made again right before anything is typed. */
	const pageStillMatches = (entry: Pending): boolean =>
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
				if ((await frame.executeJavaScript(SCRUB_SCRIPT)) === true) clean = false;
			} catch {
				// A frame that is gone holds nothing.
			}
		}
		return clean;
	};

	const holdsSecret = async (tab: SignInTab): Promise<boolean> => {
		if (!tabAlive(tab)) return false;
		for (const frame of tab.contents.frames()) {
			try {
				if ((await frame.executeJavaScript(HOLDS_SECRET_SCRIPT)) === true) return true;
			} catch {
				// A frame that is gone holds nothing.
			}
		}
		return false;
	};

	/** Keeps a tab sealed after a fill until the page has moved on or no field holds text. */
	const releaseSealLater = (tab: SignInTab): void => {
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
		void (async () => {
			if (!(await holdsSecret(tab))) release();
		})();
	};

	const settle = (entry: Pending, outcome: BrowserSignInOutcome, reason?: string): void => {
		if (entry.finished) return;
		entry.finished = true;
		// Whatever the outcome, no password outlives the request.
		entry.deferredSave = undefined;
		dispose(entry);
		pending.delete(entry.id);
		if (bySession.get(entry.request.sessionId) === entry.id) bySession.delete(entry.request.sessionId);
		if (entry.filled) releaseSealLater(entry.tab);
		else entry.tab.unseal();
		entry.finish(outcome, reason);
		publish();
	};

	const addNotice = (sessionId: string, host: string): void => {
		notices = [...notices, { id: randomUUID(), sessionId, host, at: now() }].slice(-MAX_NOTICES);
	};

	// -- typing -----------------------------------------------------------------

	const submitPage = async (entry: Pending, frame: SignInFrame): Promise<void> => {
		const submitRef = entry.request.refs?.submit;
		if (submitRef && entry.request.hooks) {
			await entry.request.hooks.clickRef(submitRef);
			return;
		}
		void frame;
		entry.tab.contents.pressEnter();
	};

	/** Focuses a field of a role in this frame (or the one an agent ref names) and types into it. */
	const typeInto = async (entry: Pending, frame: SignInFrame, role: FieldRole, text: string): Promise<boolean> => {
		if (!pageStillMatches(entry) || !sameOrigin(frame.url, entry.origin)) return false;
		const ref = role === "user" ? entry.request.refs?.user : role === "password" ? entry.request.refs?.password : undefined;
		let focused: boolean;
		if (ref && entry.request.hooks) {
			await entry.request.hooks.focusRef(ref);
			focused = await focusActive(entry, role);
		} else {
			try {
				focused = (await frame.executeJavaScript(focusFieldScript(role))) === true;
			} catch {
				focused = false;
			}
		}
		// Focus work is asynchronous: the page may have moved while it ran.
		if (!focused || !pageStillMatches(entry) || !sameOrigin(frame.url, entry.origin)) return false;
		await entry.tab.contents.insertText(text);
		entry.filled = true;
		return true;
	};

	/** After an agent ref focused something: only a field of the right kind in a same-origin frame counts. */
	const focusActive = async (entry: Pending, role: FieldRole): Promise<boolean> => {
		const script = `(() => {
  const field = document.activeElement;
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
				if ((await frame.executeJavaScript(script)) === true) return true;
			} catch {
				// Try the next frame.
			}
		}
		return false;
	};

	type Observed = "signed_in" | "wrong_password" | "needs_code" | "needs_browser";

	/** Reports what the page shows after a submit. Never submits again. */
	const observeResult = async (entry: Pending, navigatedRef: { value: boolean }): Promise<Observed> => {
		const submittedAt = now();
		const deadline = submittedAt + RESULT_TIMEOUT_MS;
		while (now() < deadline) {
			await sleep(RESULT_POLL_MS);
			if (!tabAlive(entry.tab)) return "needs_browser";
			const origin = topOrigin(entry.tab);
			const seen = origin ? await inspectPage(entry.tab, origin) : [];
			const loading = entry.tab.contents.isLoading();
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
		let clean = true;
		if (observed !== "needs_code") clean = await scrub(entry.tab);
		void clean;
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
			// A typed password the owner wants saved waits for the code to work; nothing else is kept.
			if (saved.typed && saved.save) entry.deferredSave = { ...saved.typed, auto: saved.auto };
			// The same request goes on with a code card.
			entry.card = toCard(entry.id, entry.request.sessionId, "code", entry.origin, entry.host, entry.project, [], {
				canSave: false,
				canAuto: false,
			});
			delete entry.card.saveUnavailable;
			entry.busy = false;
			publish();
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

	const runCode = async (entry: Pending, code: string): Promise<void> => {
		const seen = await inspectPage(entry.tab, entry.origin);
		const target = seen.find((item) => item.inspection.code > 0);
		if (!target || !pageStillMatches(entry)) {
			settle(entry, "needs_browser", "page_changed");
			return;
		}
		const navigated = { value: false };
		const stop = entry.tab.contents.onNavigation(() => {
			navigated.value = true;
		});
		try {
			if (!(await typeInto(entry, target.frame, "code", code))) {
				settle(entry, "needs_browser", "page_changed");
				return;
			}
			await submitPage(entry, target.frame);
			const observed = await observeResult(entry, navigated);
			await scrub(entry.tab);
			if (observed === "signed_in") {
				commitLogin(entry, undefined, entry.deferredSave, entry.deferredSave?.auto === true);
				settle(entry, "signed_in");
			} else if (observed === "needs_code" || observed === "wrong_password") settle(entry, "needs_code", "wrong_code");
			else settle(entry, "needs_browser");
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
		const first = await Promise.race([entry.result, timeout]);
		if (first === "pending") return { pending: true };
		return { outcome: first.outcome, ...(first.reason ? { reason: first.reason } : {}) };
	};

	async function request(input: BrowserSignInRequest): Promise<BrowserSignInResult> {
		const existingId = bySession.get(input.sessionId);
		const existing = existingId ? pending.get(existingId) : undefined;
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

		const seen = await inspectPage(input.tab, origin);
		if (!tabAlive(input.tab) || topOrigin(input.tab) !== origin) return { outcome: "needs_browser", reason: "page_changed" };
		const hasPassword = seen.some((item) => item.inspection.password > 0);
		const hasCode = seen.some((item) => item.inspection.code > 0);
		const hasText = seen.some((item) => item.inspection.text > 0 && item.frame.isTop);
		const captcha = seen.some((item) => item.inspection.captcha);
		const unsafeForm = seen.some((item) => item.inspection.password > 0 && item.inspection.getForm);
		if (!hasPassword && !hasCode && !hasText && !captcha) return { outcome: "needs_browser", reason: "no_login_page" };

		const project = await deps.lookupProject(input.sessionId).catch(() => undefined);
		const saved = deps.store.forOrigin(origin);
		const id = randomUUID();
		const kind: BrowserSignInCard["kind"] = captcha || unsafeForm ? "browser" : hasCode && !hasPassword ? "code" : saved.length > 0 ? "saved" : "password";
		const failed = recentFailure(origin);

		let finish!: Pending["finish"];
		const result = new Promise<{ outcome: BrowserSignInOutcome; reason?: string }>((resolve) => {
			finish = (outcome, reason) => resolve({ outcome, ...(reason ? { reason } : {}) });
		});
		const entry: Pending = {
			id,
			card: toCard(id, input.sessionId, kind, origin, host, project, kind === "saved" ? saved : [], {
				...(failed && kind !== "code" ? { error: "wrong_password" as const } : {}),
			}),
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
		return wait(entry, input);
	}

	/** An answer from Ayo's own window. The caller has already checked the sender. */
	async function answer(input: BrowserSignInAnswer): Promise<void> {
		const entry = typeof input?.id === "string" ? pending.get(input.id) : undefined;
		if (!entry || entry.finished || entry.busy) return;
		if (entry.card.kind === "password" || entry.card.kind === "saved" || entry.card.kind === "code") {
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
			case "code": {
				if (entry.card.kind !== "code") return;
				const code = typeof input.code === "string" ? input.code.trim() : "";
				if (!code || code.length > MAX_CODE_LENGTH) return;
				entry.busy = true;
				await runCode(entry, code).catch(() => settle(entry, "needs_browser", "failed"));
				return;
			}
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
		answer,
		state(): BrowserSignInState {
			const state = emptyState();
			for (const entry of pending.values()) state.cards.push({ ...entry.card });
			state.notices = notices.map((notice) => ({ ...notice }));
			return state;
		},
		dismissNotice(id: string): void {
			notices = notices.filter((notice) => notice.id !== id);
			publish();
		},
		/** The project was deleted: no card or permission for it may live on. */
		forgetProject(projectId: string): void {
			deps.store.forgetProject(projectId);
			for (const entry of [...pending.values()]) {
				if (entry.project?.id === projectId) settle(entry, "declined");
			}
		},
		/** A session ended: its card has nobody to answer to. */
		closeSession(sessionId: string): void {
			const id = bySession.get(sessionId);
			const entry = id ? pending.get(id) : undefined;
			if (entry) settle(entry, "needs_browser", "session_closed");
			notices = notices.filter((notice) => notice.sessionId !== sessionId);
		},
		dispose(): void {
			for (const entry of [...pending.values()]) settle(entry, "needs_browser", "app_closed");
		},
	};
}

export type BrowserSignIn = ReturnType<typeof createBrowserSignIn>;
