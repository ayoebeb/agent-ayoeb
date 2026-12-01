import { useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";
import { LOCAL_HOST, sessionUiKey } from "../lib/hosts";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import type { StandItem } from "../lib/stand";
import { useUiStore } from "../stores/ui-store";

/**
 * Opens the chat that explains a Stand item, at the answer of the turn that last
 * wrote it. A terminal session has no such place and only opens.
 */
export function useOpenStandExplanation() {
	const navigate = useNavigate();
	return useCallback((item: StandItem) => {
		// The card can have passed to a replacement orchestrator since.
		const sessionId = item.sourceSessionId || item.sessionId;
		const host = item.hostId === LOCAL_HOST ? undefined : item.hostId;
		useUiStore.getState().requestChatTurnFocus(sessionUiKey(sessionId, host), { turnId: item.sourceTurnId, at: item.updatedAt });
		void navigate(sessionNavigateTarget(item.projectId, sessionId, item.hostId));
	}, [navigate]);
}
