import type { SessionView } from "./api";

/** De kleur van een agent, uit wat hij doet. */
export function statusTone(status: SessionView["status"]): "working" | "needs" | "bad" | "good" | "idle" {
	switch (status) {
		case "working":
			return "working";
		case "needs_input":
		case "review_pending":
		case "changes_requested":
		case "usage_limit":
			return "needs";
		case "ci_failed":
		case "exited":
			return "bad";
		case "mergeable":
		case "approved":
		case "merged":
			return "good";
		default:
			return "idle";
	}
}

/** Wat een agent doet, in gewone woorden. */
export function statusText(session: Pick<SessionView, "status">): string {
	switch (statusTone(session.status)) {
		case "working":
			return "Agent werkt";
		case "needs":
			return "Wacht op jou";
		case "bad":
			return "Gestopt";
		case "good":
			return "Klaar";
		default:
			return "Klaar voor je bericht";
	}
}

/** Een agent die klaar is of niets meer doet: die hoort niet bij wat loopt. */
export function isFinished(status: SessionView["status"]): boolean {
	return status === "merged" || status === "terminated" || status === "idle";
}
