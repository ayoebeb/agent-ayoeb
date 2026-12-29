import { ApiError, describeError, type Api } from "./api";
import type { LinkTarget } from "./links";

export type LocalPage = Extract<LinkTarget, { kind: "local-page" }>;

/** What happened to a tap on a localhost link. */
export type LocalPageOutcome =
	/** The page is opening in the tab the tap opened. */
	| { kind: "opened" }
	/** The page is shared, but the tab could not be used: the person taps `url` once more. */
	| { kind: "ready"; url: string }
	| { kind: "failed"; message: string };

type Share = { origin: string };

/**
 * Opens a page of the PC's localhost on the phone.
 *
 * Safari only opens a window while a tap is being handled, and asking the PC
 * takes a moment. So the tab is opened first, at once, empty, and sent to the
 * page when the PC has shared it. Call this straight from the tap handler:
 * nothing may run before it. When no tab could be opened (a blocker, a home
 * screen app), the outcome is `ready` and the app shows a button that opens the
 * page with a tap of its own.
 */
export function openLocalPage(
	api: Pick<Api, "post">,
	page: LocalPage,
	open: (url: string, target: string) => Window | null = (url, target) => window.open(url, target),
): Promise<LocalPageOutcome> {
	const tab = openWaitingTab(open);
	return share(api, page).then(
		(url) => {
			if (tab && go(tab, url)) return { kind: "opened" } as const;
			return { kind: "ready", url } as const;
		},
		(error: unknown) => {
			closeQuietly(tab);
			return { kind: "failed", message: describeShareError(error, page.port) } as const;
		},
	);
}

async function share(api: Pick<Api, "post">, page: LocalPage): Promise<string> {
	const result = await api.post<Share>("/api/v1/phone-links/share", { port: page.port });
	return result.origin + page.path;
}

function openWaitingTab(open: (url: string, target: string) => Window | null): Window | null {
	try {
		// No `noopener`: the tab is sent on to the page later, which needs the handle.
		const tab = open("about:blank", "_blank");
		if (!tab) return null;
		try {
			tab.document.title = "Even openen";
			tab.document.body.textContent = "De pagina van je pc wordt geopend…";
		} catch {
			// A tab that cannot be written to is still a tab.
		}
		return tab;
	} catch {
		return null;
	}
}

function go(tab: Window, url: string): boolean {
	try {
		if (tab.closed) return false;
		tab.location.replace(url);
		return true;
	} catch {
		return false;
	}
}

function closeQuietly(tab: Window | null): void {
	try {
		tab?.close();
	} catch {
		// Nothing to close.
	}
}

/** The message for a failed share: what is wrong and, where there is one, what to do. */
export function describeShareError(error: unknown, port: number): string {
	if (error instanceof ApiError) {
		switch (error.code) {
			case "NOTHING_RUNNING":
				return `Er draait niets op poort ${port} op je pc.`;
			case "TAILSCALE_UNAVAILABLE":
				return "Tailscale is niet beschikbaar op je pc. Zet het daar aan en probeer het opnieuw.";
			case "PORT_REFUSED":
				return "Dit adres hoort bij Ayo zelf en kan hier niet worden geopend.";
			case "INVALID_PORT":
				return "Dit is geen geldig adres.";
			case "PHONE_ONLY":
				return "Open deze pagina vanuit de app op je telefoon.";
		}
		// An older Ayo on the PC has no such route.
		if (error.status === 404 || error.status === 405 || error.status === 501) return "Werk Ayo op je pc bij om deze pagina op je telefoon te openen.";
	}
	return describeError(error);
}
