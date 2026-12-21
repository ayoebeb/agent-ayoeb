/** Which view a board shows: the Stand (the default) or its agents. */
export type BoardView = "stand" | "agents";

const KEY_PREFIX = "ao.board-view:";

/** The view last chosen for a board; the Stand until the person picks the agents. */
export function readBoardView(scopeKey: string): BoardView {
	try {
		return window.localStorage.getItem(KEY_PREFIX + scopeKey) === "agents" ? "agents" : "stand";
	} catch {
		return "stand";
	}
}

export function writeBoardView(scopeKey: string, view: BoardView): void {
	try {
		if (view === "agents") window.localStorage.setItem(KEY_PREFIX + scopeKey, view);
		else window.localStorage.removeItem(KEY_PREFIX + scopeKey);
	} catch {
		// A blocked store only means the choice is not remembered.
	}
}
