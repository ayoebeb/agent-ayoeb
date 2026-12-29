// What the sign-in card and the Settings Passwords list may know. Nothing here
// ever holds a password: a password goes from the card to the main process in
// one IPC call (BrowserSignInAnswer) and is never sent back.

/** The only results an agent's `ao browser sign-in` gets. */
export type BrowserSignInOutcome =
	| "signed_in"
	| "declined"
	| "wrong_password"
	| "needs_code"
	| "needs_browser"
	| "timeout";

/**
 * password: a login page with no saved login. saved: this exact site has a
 * saved login. code: a one-time code is asked. browser: the owner must finish
 * in the Browser panel (passkey, captcha, an unusual page).
 */
export type BrowserSignInCardKind = "password" | "saved" | "code" | "browser";

export type BrowserSignInAccount = { id: string; account: string };

export type BrowserSignInCard = {
	id: string;
	sessionId: string;
	kind: BrowserSignInCardKind;
	/** The page's exact origin, from the live page. Shown in full. */
	origin: string;
	/** Host as the owner reads it. A punycode (xn--) name is shown as it is on the wire. */
	host: string;
	/** True when the host holds a punycode label: it may be a lookalike of another name. */
	lookalike: boolean;
	projectName?: string;
	/** Saved logins for this exact origin; empty for a first sign-in. */
	accounts: BrowserSignInAccount[];
	/** The account name to prefill (an editable field on a first sign-in). */
	account: string;
	/** Saving is only offered when the system can protect the password. */
	canSave: boolean;
	/** Why saving is off, when it is. */
	saveUnavailable?: "unprotected";
	/** Signing in by itself is not offered on payment and password manager sites, or without a project. */
	canAuto: boolean;
	/** The agent's last attempt on this site failed; the card says so. */
	error?: "wrong_password" | "wrong_code";
	createdAt: number;
};

export type BrowserSignInNotice = {
	id: string;
	sessionId: string;
	host: string;
	at: number;
};

export type BrowserSignInState = {
	cards: BrowserSignInCard[];
	notices: BrowserSignInNotice[];
};

export type BrowserSignInAnswer =
	| {
			id: string;
			action: "submit";
			/** A saved login to use, or empty when the password is typed. */
			loginId?: string;
			account?: string;
			/** Typed by the owner. Cleared by the main process the moment it is used. */
			password?: string;
			save?: boolean;
			auto?: boolean;
	  }
	| { id: string; action: "code"; code: string }
	| { id: string; action: "decline" }
	| { id: string; action: "done" }
	| { id: string; action: "open-browser" };

/** A saved login as the Settings list shows it. Never the password. */
export type BrowserSavedLogin = {
	id: string;
	origin: string;
	host: string;
	lookalike: boolean;
	account: string;
	/** Projects where the agent may sign in on this site without asking. */
	autoProjects: { id: string; name?: string }[];
	updatedAt: number;
};

export type BrowserSavedLoginChange = {
	id: string;
	account?: string;
	/** A new password; the old one is never shown. */
	password?: string;
	/** Turn "signs in by itself" off for these projects. */
	removeAutoProjectIds?: string[];
};

export type BrowserSignInStorageStatus = { protected: boolean; logins: BrowserSavedLogin[] };
