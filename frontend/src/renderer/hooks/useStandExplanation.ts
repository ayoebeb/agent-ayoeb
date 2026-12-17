import { useEffect, useMemo, useRef, useState } from "react";
import { TURN_MAX_OLDER_PAGES, turnExplanation } from "../components/chat/turn-navigation";
import { LOCAL_HOST } from "../lib/hosts";
import type { StandItem } from "../lib/stand";
import { useConversation } from "./useConversation";

/** Failed requests for older history before the search gives up. */
const MAX_STALLS = 3;

export type StandExplanationState =
	| { status: "loading" }
	| { status: "missing" }
	| { status: "found"; text: string };

/**
 * The orchestrator's answer behind a Stand card, read from the chat history the
 * chat itself uses. Older pages are loaded until the authoring turn is whole.
 */
export function useStandExplanation(item: StandItem): StandExplanationState {
	// The card can have passed to a replacement orchestrator since.
	const sessionId = item.sourceSessionId || item.sessionId;
	const turnId = item.sourceTurnId;
	const { snapshot, isLoading, isLoadingOlder, isRefreshing = false, hasOlder, loadOlder } = useConversation(
		turnId ? sessionId : undefined,
		item.hostId === LOCAL_HOST ? undefined : item.hostId,
	);
	const at = Date.parse(item.updatedAt);
	const found = useMemo(
		() => (snapshot && turnId ? turnExplanation(snapshot, turnId, at) : undefined),
		[snapshot, turnId, at],
	);
	const search = useRef({ pages: 0, items: -1, stalls: 0 });
	const [gaveUp, setGaveUp] = useState(false);
	const loaded = snapshot?.items.length ?? 0;
	const needsOlder = Boolean(found && !found.whole && hasOlder && !gaveUp);
	useEffect(() => {
		if (!needsOlder || isLoadingOlder || isRefreshing) return;
		const state = search.current;
		if (state.items !== loaded) {
			state.items = loaded;
			state.stalls = 0;
			state.pages += 1;
		} else {
			state.stalls += 1;
		}
		if (state.pages > TURN_MAX_OLDER_PAGES || state.stalls > MAX_STALLS) {
			setGaveUp(true);
			return;
		}
		loadOlder();
		// eslint-disable-next-line react-hooks/exhaustive-deps -- loadOlder is new on every render
	}, [needsOlder, isLoadingOlder, isRefreshing, loaded]);

	if (!turnId) return { status: "missing" };
	if (!found) return { status: isLoading ? "loading" : "missing" };
	if (needsOlder) return { status: "loading" };
	if (found.text) return { status: "found", text: found.text };
	return { status: isRefreshing ? "loading" : "missing" };
}
