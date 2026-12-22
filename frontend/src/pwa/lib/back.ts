import { useEffect, useRef } from "react";

// Full-screen views can sit on top of each other (a chat, a file opened from it,
// another chat opened from a link in the file). Each one owns one history
// entry, and the phone's back gesture must close only the one on top.
//
// Every entry we push says how deep it is (`ayoDepth`). A `popstate` is read
// from that depth alone: views above the depth we landed on are closed. Going
// back ourselves (a view closed by its button) removes the view from the stack
// first, so the stack already matches the depth and that `popstate` closes
// nothing, however late it arrives.
type Entry = { close: () => void; pending: boolean; timer?: ReturnType<typeof setTimeout> };
const stack: Entry[] = [];
let listening = false;

function landedDepth(): number {
	const depth = (window.history.state as { ayoDepth?: unknown } | null)?.ayoDepth;
	return typeof depth === "number" ? depth : 0;
}

function onPop() {
	const depth = landedDepth();
	while (stack.length > depth) stack.pop()?.close();
}

/**
 * Lets the phone's back gesture close a full-screen view instead of leaving the
 * app: opening the view adds a history entry, and going back removes it.
 *
 * Leaving is decided a moment after the cleanup runs. React's StrictMode (and
 * any quick remount) cleans up and mounts again at once; that must keep the
 * same entry instead of going back and pushing again.
 */
export function useBackToClose(open: boolean, close: () => void): void {
	const closeRef = useRef(close);
	closeRef.current = close;
	const entryRef = useRef<Entry>(undefined);
	useEffect(() => {
		if (!open) return;
		let entry = entryRef.current;
		if (entry && stack.includes(entry)) {
			clearTimeout(entry.timer);
			entry.pending = false;
		} else {
			entry = { close: () => closeRef.current(), pending: false };
			entryRef.current = entry;
			stack.push(entry);
			window.history.pushState({ ayoOverlay: true, ayoDepth: stack.length }, "");
		}
		if (!listening) {
			window.addEventListener("popstate", onPop);
			listening = true;
		}
		const mine = entry;
		return () => {
			mine.pending = true;
			mine.timer = setTimeout(() => {
				if (!mine.pending) return;
				const at = stack.indexOf(mine);
				if (at < 0) return; // closed by the gesture, which already took its entry
				// Closed by a button: drop the entry it added, so back still leaves the app once.
				stack.splice(at, 1);
				entryRef.current = undefined;
				window.history.back();
			}, 0);
		};
	}, [open]);
}
