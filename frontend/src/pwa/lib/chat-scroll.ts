import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

/** Closer than this to the end counts as "at the bottom": a thumb never rests on an exact pixel. */
export const NEAR_BOTTOM_PX = 72;

type Metrics = { scrollHeight: number; scrollTop: number; clientHeight: number };

export function distanceFromBottom(el: Metrics): number {
	return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

export function isNearBottom(el: Metrics, threshold = NEAR_BOTTOM_PX): boolean {
	return distanceFromBottom(el) <= threshold;
}

/**
 * Where to scroll after content was added above what the reader is looking at,
 * so that what they look at does not move. (iOS Safari has no scroll anchoring.)
 */
export function scrollAfterPrepend(scrollTop: number, heightBefore: number, heightAfter: number): number {
	return scrollTop + Math.max(0, heightAfter - heightBefore);
}

/**
 * A chat that opens on its newest message and follows new ones only for a reader
 * who is at the bottom. Someone reading further up is never pulled down.
 *  - `changeKey` changes when something is added at the end (a message, more text of one, a sent one).
 *  - `prependKey` changes when something is added above (older messages shown); a reader higher up keeps their place.
 * Growth that has no key (a picture arriving, the formatted text replacing plain text, the box above growing)
 * is seen by resize observers and treated the same way.
 */
export function useChatScroll({ changeKey, prependKey }: { changeKey: string | number; prependKey: number }) {
	const scrollerRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const stuck = useRef(true);
	const lastHeight = useRef(0);
	/** Where the scroller was when we last put it, or the reader last left it. */
	const knownTop = useRef(-1);

	const pin = useCallback(() => {
		const el = scrollerRef.current;
		if (!el) return;
		el.scrollTop = el.scrollHeight;
		knownTop.current = el.scrollTop;
		lastHeight.current = el.scrollHeight;
	}, []);

	/** The reader sent something: they want to see it, wherever they were. */
	const stick = useCallback(() => {
		stuck.current = true;
		pin();
	}, [pin]);

	// Before the first paint a stuck chat is already at its end: no visible jump on opening.
	useLayoutEffect(() => {
		if (stuck.current) pin();
	}, [changeKey, pin]);

	useLayoutEffect(() => {
		const el = scrollerRef.current;
		if (!el) return;
		if (stuck.current) pin();
		else {
			el.scrollTop = scrollAfterPrepend(el.scrollTop, lastHeight.current, el.scrollHeight);
			lastHeight.current = el.scrollHeight;
		}
	}, [prependKey, pin]);

	useEffect(() => {
		const el = scrollerRef.current;
		const content = contentRef.current;
		if (!el) return;
		lastHeight.current = el.scrollHeight;
		const onScroll = () => {
			// A scroll event can arrive after the content grew but before we followed it
			// (history drawn above, a table or picture below). The position is then
			// unchanged: the reader did nothing, so what they chose (stuck or not) stands.
			const moved = Math.abs(el.scrollTop - knownTop.current) >= 1;
			knownTop.current = el.scrollTop;
			if (moved) stuck.current = isNearBottom(el);
			else if (stuck.current) pin();
			lastHeight.current = el.scrollHeight;
		};
		el.addEventListener("scroll", onScroll, { passive: true });
		const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
			if (stuck.current) {
				pin();
				// Iets dat groeit wordt soms pas een beeld later getekend: eind dan opnieuw.
				window.requestAnimationFrame(() => {
					if (stuck.current) pin();
				});
			} else lastHeight.current = el.scrollHeight;
		});
		observer?.observe(el);
		if (content) observer?.observe(content);
		// Een foto die klaar is met laden groeit soms pas daarna een beetje (iOS): ook dat telt, en één beeld later nog eens kijken.
		const onLoad = () => {
			if (!stuck.current) return;
			pin();
			window.requestAnimationFrame(() => {
				if (stuck.current) pin();
			});
		};
		content?.addEventListener("load", onLoad, true);
		return () => {
			content?.removeEventListener("load", onLoad, true);
			el.removeEventListener("scroll", onScroll);
			observer?.disconnect();
		};
	}, [pin]);

	return { scrollerRef, contentRef, stick };
}

/** Grows a text box with what is typed, up to `max` px, and then it scrolls. */
export function fitHeight(el: HTMLTextAreaElement, max: number): void {
	el.style.height = "auto";
	const border = el.offsetHeight - el.clientHeight;
	el.style.height = `${Math.min(el.scrollHeight + border, max)}px`;
}
