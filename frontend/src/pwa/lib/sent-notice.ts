import { useCallback, useEffect, useRef, useState } from "react";

/** How long a confirmation stays on screen. */
export const SENT_NOTICE_MS = 2500;

/**
 * A short confirmation ("Sent") that clears itself. The card the answer was for
 * disappears at once, so without this the person would not know the answer went.
 */
export function useSentNotice(): [string, (text?: string) => void] {
	const [text, setText] = useState("");
	const timer = useRef<number | undefined>(undefined);
	useEffect(() => () => window.clearTimeout(timer.current), []);
	const flash = useCallback((next = "Sent") => {
		window.clearTimeout(timer.current);
		setText(next);
		timer.current = window.setTimeout(() => setText(""), SENT_NOTICE_MS);
	}, []);
	return [text, flash];
}
