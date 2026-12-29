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
	| "timeout"
	// The sign-in code step (see the card kind "code"): the owner allowed the agent
	// to read the code from email, the code was wrong, or no permission was open.
	| "code_allowed"
	| "wrong_code"
	| "no_permission"
	| "expired";

/**
 * password: a login page with no saved login. saved: this exact site has a
 * saved login. code: a one-time code is asked (see BrowserSignInCard.code).
 * browser: the owner must finish in the Browser panel (passkey, captcha, an
 * unusual page). qr: the page signs in with a QR code that the owner scans with
 * their phone (see BrowserSignInCard.qr).
 */
export type BrowserSignInCardKind = "password" | "saved" | "code" | "browser" | "qr";

/**
 * The QR part of a card. The picture is the page's own, read inside the page and
 * sent only to Ayo's own window. It is never sent to the agent, the daemon, a
 * log or a file, and it is dropped from the card the moment the page replaces it.
 */
export type BrowserSignInQr = {
	/**
	 * ready: the picture is the page's current code. refreshing: the page is
	 * replacing or has expired the code, so no picture is shown. confirm: the code
	 * was taken and the page waits for a step on the phone.
	 */
	status: "ready" | "refreshing" | "confirm";
	/** The page's code as a PNG data URL, cropped to the code with a white margin. Only when status is ready. */
	image?: string;
	/** The page has its own button for a new code, so "New code" can press it. */
	canRefresh: boolean;
	/** The page also has a password form: the card offers "Use a password". */
	passwordAvailable: boolean;
	/** A short code the page shows while it waits for the phone (a number to confirm). */
	pageCode?: string;
	/** A bank or payment site: signing in only, never a payment. */
	sensitive: boolean;
	/** The tab uses the Temporary profile: this sign-in is forgotten when the chat closes. */
	temporary: boolean;
	/**
	 * scan: the picture. phone: the owner types a phone number. code: the page
	 * showed a code that the owner types in the app on the phone (WhatsApp).
	 */
	route: "scan" | "phone" | "code";
	/** The site has a known "link with a phone number" route, so "Use a code instead" is offered. */
	codeRoute: boolean;
	/** The 8-character code the page shows. Only while route is code. */
	pairingCode?: string;
	/** The phone-number route is working in the page (up to about 25 s): the card shows that and takes no second number. */
	phoneWorking?: boolean;
	/** Why the phone route did not work: the page changed or refused. The owner can open the browser. */
	routeError?: "failed";
};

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
	/** Only on a qr card. */
	qr?: BrowserSignInQr;
	/** A password card whose page also shows a QR code: "Use a QR code" is offered. */
	qrAvailable?: boolean;
	/** Only on a code card. */
	code?: {
		/**
		 * ask: the agent asks to read the code from email (Deny, Allow once, Always).
		 * waiting: allowed, the agent is reading its mail.
		 * self: the owner types the code.
		 */
		phase: "ask" | "waiting" | "self";
		/** "Always allow for this site" may be offered (project known, not a payment, password manager or email site). */
		canAlways: boolean;
		/** Why the owner is typing: the agent has no email access, or found no code in it. */
		fallback?: "no_email" | "no_code";
		/** When an allowed permission stops counting. */
		expiresAt?: number;
	};
	createdAt: number;
};

/**
 * A small line in the chat after a step: signed in by itself, details sent,
 * code entered. A preview is only ever made of a page that holds no password
 * or code.
 */
export type BrowserSignInNotice = {
	id: string;
	sessionId: string;
	host: string;
	at: number;
	kind: "signed_in" | "details_sent" | "code_entered";
	preview?: { title: string; image: string };
};

/** What the owner's window hears after an answer. `accepted` is false only when it should try again. */
export type BrowserSignInAnswerResult = { accepted: boolean; state: BrowserSignInState };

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
	/** The permission step of a code card. */
	| { id: string; action: "code-allow"; always?: boolean }
	/** On a code card in "ask" or "waiting": the owner types the code. */
	| { id: string; action: "code-self" }
	| { id: string; action: "decline" }
	| { id: string; action: "done" }
	| { id: string; action: "open-browser" }
	/** Password card -> QR card, and back. */
	| { id: string; action: "use-qr" }
	| { id: string; action: "use-password" }
	/** Presses the page's own button for a new code. */
	| { id: string; action: "qr-refresh" }
	/** "Use a code instead": shows the phone number form, goes back to the picture, or sends the number. */
	| { id: string; action: "qr-use-code" }
	| { id: string; action: "qr-scan" }
	| { id: string; action: "qr-phone"; phone: string }
	/** The card is for a Temporary profile: the owner chooses a named one in the Browser panel. */
	| { id: string; action: "choose-profile" };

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

/** "Always allow reading the sign-in code from email" for one exact site in one project. */
export type BrowserCodePermission = {
	origin: string;
	host: string;
	lookalike: boolean;
	projectId: string;
	projectName?: string;
};

export type BrowserSignInStorageStatus = {
	protected: boolean;
	logins: BrowserSavedLogin[];
	codePermissions: BrowserCodePermission[];
};
