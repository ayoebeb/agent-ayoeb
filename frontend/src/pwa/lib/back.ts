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
//
// A `popstate` nobody here caused is the phone's own back gesture. On an iPhone
// that gesture draws its own slide, and a view that then animates its own
// leaving would be a second animation for one swipe, so such a close is told to
// be `instant`. Elsewhere (a hardware back button) nothing was drawn, and the
// view leaves with its own animation.
type Entry = { close: (instant: boolean) => void; pending: boolean; timer?: ReturnType<typeof setTimeout> };
const stack: Entry[] = [];
let listening = false;

function landedDepth(): number {
	const depth = (window.history.state as { ayoDepth?: unknown } | null)?.ayoDepth;
	return typeof depth === "number" ? depth : 0;
}

/** Whether the phone itself draws the back gesture: iPhones and iPads do, in Safari and in a home screen app. */
export function systemDrawsBack(nav: Pick<Navigator, "userAgent" | "maxTouchPoints"> & { platform?: string } = navigator): boolean {
	return /iPhone|iPad|iPod/.test(nav.userAgent) || (nav.platform === "MacIntel" && nav.maxTouchPoints > 1);
}

function onPop() {
	const depth = landedDepth();
	const instant = systemDrawsBack();
	while (stack.length > depth) stack.pop()?.close(instant);
}

/**
 * Lets the phone's back gesture close a full-screen view instead of leaving the
 * app: opening the view adds a history entry, and going back removes it.
 *
 * Leaving is decided a moment after the cleanup runs. React's StrictMode (and
 * any quick remount) cleans up and mounts again at once; that must keep the
 * same entry instead of going back and pushing again.
 */
export function useBackToClose(open: boolean, close: (instant: boolean) => void): void {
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
			entry = { close: (instant) => closeRef.current(instant), pending: false };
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
