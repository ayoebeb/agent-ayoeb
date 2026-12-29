import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserSignInAnswer, BrowserSignInCard, BrowserSignInNotice, BrowserSignInState } from "../../shared/browser-signin";
import { aoBridge } from "../lib/bridge";

const EMPTY: BrowserSignInState = { cards: [], notices: [] };

/** Every open sign-in card and "signed in" line, kept in step with the main process. */
export function useBrowserSignInState(): BrowserSignInState {
	const bridge = aoBridge.browser?.signIn;
	const [state, setState] = useState<BrowserSignInState>(EMPTY);
	useEffect(() => {
		if (!bridge) return undefined;
		let active = true;
		void bridge.state().then((next) => {
			if (active) setState(next);
		}).catch(() => undefined);
		const unsubscribe = bridge.onChanged((next) => {
			if (active) setState(next);
		});
		return () => {
			active = false;
			unsubscribe();
		};
	}, [bridge]);
	return state;
}

export type BrowserSignInSession = {
	card?: BrowserSignInCard;
	notices: BrowserSignInNotice[];
	/** Sends the owner's answer. The caller clears its own copy of a password straight after. */
	/** Resolves to false when the answer was not taken and the owner should try again. */
	answer: (answer: BrowserSignInAnswer) => Promise<boolean>;
	dismissNotice: (id: string) => void;
};

/**
 * The card and notices that belong to one session. The Browser panel opens when
 * the main process asks for it for this session.
 */
export function useBrowserSignIn(sessionId: string | undefined, openPanel?: () => void): BrowserSignInSession {
	const bridge = aoBridge.browser?.signIn;
	const state = useBrowserSignInState();
	const openPanelRef = useRef(openPanel);
	openPanelRef.current = openPanel;

	useEffect(() => {
		if (!bridge || !sessionId) return undefined;
		return bridge.onOpenPanel((requested) => {
			if (requested === sessionId) openPanelRef.current?.();
		});
	}, [bridge, sessionId]);

	const answer = useCallback(
		async (input: BrowserSignInAnswer) => {
			const result = await bridge?.answer(input);
			return result?.accepted !== false;
		},
		[bridge],
	);
	const dismissNotice = useCallback(
		(id: string) => {
			void bridge?.dismissNotice(id);
		},
		[bridge],
	);
	const card = sessionId ? state.cards.find((candidate) => candidate.sessionId === sessionId) : undefined;
	const notices = sessionId ? state.notices.filter((notice) => notice.sessionId === sessionId) : [];
	return { card, notices, answer, dismissNotice };
}

/**
 * Tells the owner an agent waits for a sign-in, the way a question does. It
 * stays quiet while the owner is already looking at that session. Only the
 * site name is shown; a card is answered in Ayo's own window, never from the
 * notification.
 */
export function useBrowserSignInNotifications(
	isWatching: (sessionId: string) => boolean,
	text: (host: string, kind: string) => { title: string; body: string },
): void {
	const state = useBrowserSignInState();
	const seen = useRef(new Set<string>());
	const watchingRef = useRef(isWatching);
	watchingRef.current = isWatching;
	const textRef = useRef(text);
	textRef.current = text;
	useEffect(() => {
		const open = new Set(state.cards.map((card) => card.id));
		for (const id of seen.current) if (!open.has(id)) seen.current.delete(id);
		for (const card of state.cards) {
			if (seen.current.has(card.id)) continue;
			seen.current.add(card.id);
			const copy = textRef.current(card.host, card.kind);
			void aoBridge.notifications.show({
				id: `browser-signin:${card.id}`,
				title: copy.title,
				body: copy.body,
				type: "needs_input",
				watched: watchingRef.current(card.sessionId) && document.visibilityState === "visible" && document.hasFocus(),
			});
		}
	}, [state.cards]);
}
