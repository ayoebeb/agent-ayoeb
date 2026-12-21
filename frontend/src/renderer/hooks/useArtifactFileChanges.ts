import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { subscribeArtifactFileChanges } from "../lib/artifact-file-events";
import type { WorkspaceSession } from "../types/workspace";

/**
 * While enabled, rereads a session's open artifact as soon as its file
 * changes, so an agent's edits show without reopening it. The session's files
 * are followed through the daemon's artifact stream.
 */
export function useArtifactFileChanges(session: Pick<WorkspaceSession, "id">, enabled: boolean) {
	const queryClient = useQueryClient();
	useEffect(() => {
		if (!enabled || !session.id) return;
		return subscribeArtifactFileChanges(session.id, queryClient);
	}, [enabled, queryClient, session.id]);
}
