// A notification opens the exact card it is about. The PC writes the address as
// "?kaart=<kind>&p=<project>&i=<id>" (backend/internal/push/standalerts): kind
// "item" is a card of the Stand, any other kind a derived item (an orchestrator
// question, a parked Autopilot item). Here that becomes the key the Voor jou
// screens know the card by.

export type CardLink = { kind: string; projectId: string; id: string };

const KINDS = new Set(["item", "orchestrator_input", "autopilot_parked", "usage_prompt", "autonomous", "worker"]);

/** The card a query string names, or nothing when it names none. Takes "?kaart=..." or a whole address. */
export function parseCardLink(search: string): CardLink | undefined {
	const query = search.includes("?") ? search.slice(search.indexOf("?")) : search;
	const params = new URLSearchParams(query);
	const kind = params.get("kaart") ?? "";
	const projectId = params.get("p") ?? "";
	const id = params.get("i") ?? "";
	if (!KINDS.has(kind) || !projectId || !id) return undefined;
	return { kind, projectId, id };
}

/** The key (as in standItemKey and standAutoKey) of the card a link names. The phone has one PC, whose host is "local" (see queries.ts). */
export function cardKey(link: CardLink, host: string): string {
	return link.kind === "item" ? `${host}:${link.projectId}:${link.id}` : `${host}:${link.kind}:${link.projectId}:${link.id}`;
}

/** The address without the card in it, so that reloading the app does not open the card again. */
export function withoutCardLink(href: string): string {
	const url = new URL(href);
	for (const name of ["kaart", "p", "i"]) url.searchParams.delete(name);
	return url.pathname + url.search + url.hash;
}
