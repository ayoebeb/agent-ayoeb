import { useEffect, useRef } from "react";

/**
 * Lets the phone's back gesture close a full-screen view instead of leaving the
 * app: opening the view adds a history entry, and going back removes it.
 */
export function useBackToClose(open: boolean, close: () => void): void {
	const closeRef = useRef(close);
	closeRef.current = close;
	useEffect(() => {
		if (!open) return;
		window.history.pushState({ ayoOverlay: true }, "");
		let closedByGesture = false;
		const onPop = () => {
			closedByGesture = true;
			closeRef.current();
		};
		window.addEventListener("popstate", onPop);
		return () => {
			window.removeEventListener("popstate", onPop);
			// Closed by a button: drop the entry it added, so back still leaves the app once.
			if (!closedByGesture && (window.history.state as { ayoOverlay?: boolean } | null)?.ayoOverlay) window.history.back();
		};
	}, [open]);
}
