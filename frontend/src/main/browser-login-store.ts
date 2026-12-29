// Saved logins for the Browser panel. The file lives under ~/.ao/electron (the
// desktop data dir), holds every password encrypted by the operating system's
// protected storage, and is written atomically. There is no plain text
// fallback: without protected storage nothing is saved and nothing is read.
//
// Only the main process opens this store. No daemon route, CLI command or page
// can list, read or change it, and nothing here ever returns a password to the
// renderer: `reveal` is for the main process to type it into a page.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BrowserCodePermission, BrowserSavedLogin, BrowserSavedLoginChange } from "../shared/browser-signin";
import { isLookalikeHost, parseSignInOrigin } from "./browser-signin-policy";
import type { PasswordCipher } from "./remotes-store";

type StoredLogin = {
	id: string;
	origin: string;
	account: string;
	sealed: string;
	/** Projects where the agent may sign in here without a card. */
	auto: string[];
	/** The display name of those projects at the time, for the settings list only. */
	autoNames?: Record<string, string>;
	createdAt: number;
	updatedAt: number;
};

/** "Always allow the agent to read the sign-in code from my email" for one exact site in one project. No secret. */
type StoredCodePermission = { origin: string; projectId: string; projectName?: string; createdAt: number };

export type BrowserLoginStoreOptions = {
	filePath: string;
	/** Resolved on every call: protected storage may only be usable once the app is ready. */
	cipher: () => PasswordCipher | null;
	now?: () => number;
};

const MAX_LOGINS = 500;
const MAX_ACCOUNT_LENGTH = 256;
const MAX_PASSWORD_LENGTH = 1024;

export class LoginStoreUnavailableError extends Error {
	constructor() {
		super("Saving passwords needs protected storage, which is not available on this computer.");
	}
}

function isStoredLogin(value: unknown): value is StoredLogin {
	if (!value || typeof value !== "object") return false;
	const login = value as Record<string, unknown>;
	return (
		typeof login.id === "string" &&
		typeof login.origin === "string" &&
		typeof login.account === "string" &&
		typeof login.sealed === "string" &&
		Array.isArray(login.auto) &&
		login.auto.every((id) => typeof id === "string") &&
		parseSignInOrigin(login.origin as string) !== null
	);
}

export function createBrowserLoginStore(options: BrowserLoginStoreOptions) {
	const now = options.now ?? Date.now;

	const load = (): StoredLogin[] => {
		try {
			const parsed = JSON.parse(readFileSync(options.filePath, "utf8")) as { logins?: unknown };
			return Array.isArray(parsed.logins) ? parsed.logins.filter(isStoredLogin) : [];
		} catch {
			// A missing or damaged file means no saved logins.
			return [];
		}
	};

	const loadCodePermissions = (): StoredCodePermission[] => {
		try {
			const parsed = JSON.parse(readFileSync(options.filePath, "utf8")) as { codeEmail?: unknown };
			if (!Array.isArray(parsed.codeEmail)) return [];
			return parsed.codeEmail.filter(
				(item): item is StoredCodePermission =>
					!!item &&
					typeof item === "object" &&
					typeof (item as StoredCodePermission).origin === "string" &&
					typeof (item as StoredCodePermission).projectId === "string" &&
					parseSignInOrigin((item as StoredCodePermission).origin) !== null,
			);
		} catch {
			return [];
		}
	};

	const persistFile = (logins: StoredLogin[], codeEmail: StoredCodePermission[]): void => {
		mkdirSync(path.dirname(options.filePath), { recursive: true, mode: 0o700 });
		const temporary = `${options.filePath}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, `${JSON.stringify({ version: 1, logins, codeEmail })}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
			renameSync(temporary, options.filePath);
		} catch (error) {
			rmSync(temporary, { force: true });
			throw error;
		}
	};

	const persist = (logins: StoredLogin[]): void => persistFile(logins, loadCodePermissions());

	const publicCodePermission = (item: StoredCodePermission): BrowserCodePermission => {
		const host = new URL(item.origin).hostname;
		return {
			origin: item.origin,
			host,
			lookalike: isLookalikeHost(host),
			projectId: item.projectId,
			...(item.projectName ? { projectName: item.projectName } : {}),
		};
	};

	const requireCipher = (): PasswordCipher => {
		const cipher = options.cipher();
		if (!cipher) throw new LoginStoreUnavailableError();
		return cipher;
	};

	const publicLogin = (login: StoredLogin): BrowserSavedLogin => {
		const host = new URL(login.origin).hostname;
		return {
			id: login.id,
			origin: login.origin,
			host,
			lookalike: isLookalikeHost(host),
			account: login.account,
			autoProjects: login.auto.map((id) => ({ id, ...(login.autoNames?.[id] ? { name: login.autoNames[id] } : {}) })),
			updatedAt: login.updatedAt,
		};
	};

	return {
		/** Whether passwords can be saved and read at all right now. */
		available(): boolean {
			return options.cipher() !== null;
		},
		/** Logins for the Settings list and the card: never a password. */
		list(): BrowserSavedLogin[] {
			return load().map(publicLogin);
		},
		/** Only an exact origin match: a saved login is never offered on another origin. */
		forOrigin(origin: string): BrowserSavedLogin[] {
			return load()
				.filter((login) => login.origin === origin)
				.map(publicLogin);
		},
		get(id: string): BrowserSavedLogin | undefined {
			const login = load().find((candidate) => candidate.id === id);
			return login ? publicLogin(login) : undefined;
		},
		/** The saved password, for the main process to type into the exact origin it was saved for. */
		reveal(id: string, origin: string): string | null {
			const login = load().find((candidate) => candidate.id === id);
			if (!login || login.origin !== origin) return null;
			const cipher = options.cipher();
			if (!cipher) return null;
			try {
				return cipher.decrypt(login.sealed);
			} catch {
				// Sealed by another keychain; it cannot be used here.
				return null;
			}
		},
		/** Saves or replaces the login for this origin and account. */
		save(input: { origin: string; account: string; password: string }): BrowserSavedLogin {
			const parsed = parseSignInOrigin(input.origin);
			const account = input.account.trim();
			if (!parsed) throw new Error("This address cannot hold a saved login.");
			if (!account || account.length > MAX_ACCOUNT_LENGTH) throw new Error("The account name is not valid.");
			if (!input.password || input.password.length > MAX_PASSWORD_LENGTH) throw new Error("The password is not valid.");
			const cipher = requireCipher();
			const sealed = cipher.encrypt(input.password);
			const logins = load();
			const existing = logins.find((login) => login.origin === parsed.origin && login.account === account);
			const timestamp = now();
			let saved: StoredLogin;
			if (existing) {
				existing.sealed = sealed;
				existing.updatedAt = timestamp;
				saved = existing;
			} else {
				if (logins.length >= MAX_LOGINS) throw new Error("There are too many saved logins. Delete one first.");
				saved = { id: randomUUID(), origin: parsed.origin, account, sealed, auto: [], createdAt: timestamp, updatedAt: timestamp };
				logins.push(saved);
			}
			persist(logins);
			return publicLogin(saved);
		},
		/** Settings: rename, replace the password, switch "by itself" off for projects. */
		update(change: BrowserSavedLoginChange): BrowserSavedLogin {
			const logins = load();
			const login = logins.find((candidate) => candidate.id === change.id);
			if (!login) throw new Error("This login no longer exists.");
			if (change.account !== undefined) {
				const account = change.account.trim();
				if (!account || account.length > MAX_ACCOUNT_LENGTH) throw new Error("The account name is not valid.");
				login.account = account;
			}
			if (change.password !== undefined) {
				if (!change.password || change.password.length > MAX_PASSWORD_LENGTH) throw new Error("The password is not valid.");
				login.sealed = requireCipher().encrypt(change.password);
			}
			if (change.removeAutoProjectIds?.length) {
				const removed = new Set(change.removeAutoProjectIds);
				login.auto = login.auto.filter((id) => !removed.has(id));
				for (const id of removed) if (login.autoNames) delete login.autoNames[id];
			}
			login.updatedAt = now();
			persist(logins);
			return publicLogin(login);
		},
		/** Turns "sign in by itself" on for a project. Only the owner's click on the card does this. */
		allowAuto(id: string, project: { id: string; name?: string }): void {
			const logins = load();
			const login = logins.find((candidate) => candidate.id === id);
			if (!login || !project.id) return;
			if (!login.auto.includes(project.id)) login.auto.push(project.id);
			if (project.name) (login.autoNames ??= {})[project.id] = project.name.slice(0, 120);
			persist(logins);
		},
		/** Whether this exact login may sign in by itself in this project. */
		autoAllowed(id: string, projectId: string | undefined): boolean {
			if (!projectId) return false;
			return load().some((login) => login.id === id && login.auto.includes(projectId));
		},
		/** "Always allow reading the sign-in code from email" on this exact site in this project. */
		allowCodeEmail(origin: string, project: { id: string; name?: string }): void {
			const parsed = parseSignInOrigin(origin);
			if (!parsed || !project.id) return;
			const items = loadCodePermissions();
			if (items.some((item) => item.origin === parsed.origin && item.projectId === project.id)) return;
			items.push({ origin: parsed.origin, projectId: project.id, ...(project.name ? { projectName: project.name.slice(0, 120) } : {}), createdAt: now() });
			persistFile(load(), items.slice(-MAX_LOGINS));
		},
		codeEmailAllowed(origin: string, projectId: string | undefined): boolean {
			if (!projectId) return false;
			return loadCodePermissions().some((item) => item.origin === origin && item.projectId === projectId);
		},
		listCodeEmail(): BrowserCodePermission[] {
			return loadCodePermissions().map(publicCodePermission);
		},
		removeCodeEmail(origin: string, projectId: string): void {
			const items = loadCodePermissions();
			const remaining = items.filter((item) => !(item.origin === origin && item.projectId === projectId));
			if (remaining.length !== items.length) persistFile(load(), remaining);
		},
		/** Takes away every "by itself" permission a project had. Called as soon as the project is deleted. */
		forgetProject(projectId: string): void {
			const codeItems = loadCodePermissions();
			const codeRemaining = codeItems.filter((item) => item.projectId !== projectId);
			if (codeRemaining.length !== codeItems.length) persistFile(load(), codeRemaining);
			const logins = load();
			let changed = false;
			for (const login of logins) {
				if (!login.auto.includes(projectId)) continue;
				login.auto = login.auto.filter((id) => id !== projectId);
				if (login.autoNames) delete login.autoNames[projectId];
				changed = true;
			}
			if (changed) persist(logins);
		},
		/** Takes away "by itself" for every project, for one login (after a wrong password). */
		suspendAuto(id: string): void {
			const logins = load();
			const login = logins.find((candidate) => candidate.id === id);
			if (!login || login.auto.length === 0) return;
			login.auto = [];
			login.autoNames = undefined;
			persist(logins);
		},
		remove(id: string): void {
			const logins = load();
			const remaining = logins.filter((login) => login.id !== id);
			if (remaining.length !== logins.length) persist(remaining);
		},
	};
}

export type BrowserLoginStore = ReturnType<typeof createBrowserLoginStore>;
