import { useState } from "react";

const KEY = "ao.stand.all-projects";

/**
 * Whether the Stand rail shows every project or only the orchestrator's own.
 * A viewing preference, so it is only remembered in this window's storage.
 */
export function useStandAllProjects(): [boolean, (all: boolean) => void] {
	const [all, setAll] = useState(() => {
		try {
			return window.localStorage.getItem(KEY) === "true";
		} catch {
			return false;
		}
	});
	const set = (next: boolean) => {
		setAll(next);
		try {
			window.localStorage.setItem(KEY, String(next));
		} catch {
			// The choice then lasts as long as this view does.
		}
	};
	return [all, set];
}
