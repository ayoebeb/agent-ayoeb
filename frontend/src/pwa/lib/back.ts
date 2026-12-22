import { useEffect, useRef } from "react";

// Full-screen views can sit on top of each other (a chat, a file opened from it,
// another chat opened from a link in the file). Each one owns one history
// entry, and the phone's back gesture must close only the one on top.
type Entry = { close: () => void };
const stack: Entry[] = [];
/** Pops this code started itself (a view closed by its own button) and must not act on. */
let ownPops = 0;
let listening = false;

function onPop() {
	if (ownPops > 0) {
		ownPops -= 1;
		return;
	}
	stack.pop()?.close();
}

/**
 * Lets the phone's back gesture close a full-screen view instead of leaving the
 * app: opening the view adds a history entry, and going back removes it.
 */
export function useBackToClose(open: boolean, close: () => void): void {
	const closeRef = useRef(close);
	closeRef.current = close;
	useEffect(() => {
		if (!open) return;
		const entry: Entry = { close: () => closeRef.current() };
		window.history.pushState({ ayoOverlay: true }, "");
		stack.push(entry);
		if (!listening) {
			window.addEventListener("popstate", onPop);
			listening = true;
		}
		return () => {
			const at = stack.indexOf(entry);
			if (at < 0) return; // closed by the gesture, which already took its entry
			// Closed by a button: drop the entry it added, so back still leaves the app once.
			stack.splice(at, 1);
			ownPops += 1;
			window.history.back();
		};
	}, [open]);
}
