import { apiErrorException } from "../lib/api-error-exception";
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import type { WorkspaceSession } from "../types/workspace";
import { workspaceQueryKeyForHost } from "./useWorkspaceQuery";
import { apiClient } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import { isLocal } from "../lib/hosts";
import { forgetRemoteUnpin, unpinRemoteSession } from "../lib/remote-session-unpins";

export const pinSessionMutationKey = ["pin-session"] as const;
export const unpinSessionMutationKey = ["unpin-session"] as const;

/** A session another host's daemon owns, as opposed to this computer's. */
function remoteHostOf(session: WorkspaceSession): string | undefined {
	return session.hostId && !isLocal(session.hostId) ? session.hostId : undefined;
}

function refreshAfterPin(queryClient: QueryClient, session: WorkspaceSession) {
	return queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(session.hostId) });
}

export function usePinSession() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationKey: pinSessionMutationKey,
		mutationFn: async (session: WorkspaceSession) => {
			const { error, response } = await (session.hostId ? clientForSessionHost(session.hostId) : apiClient).POST("/api/v1/sessions/{sessionId}/pin", {
				params: { path: { sessionId: session.id } },
			});
			if (error) {
				const fallback = response ? `Failed to pin session (${response.status})` : "Failed to pin session";
				throw apiErrorException(error, fallback);
			}
		},
		onMutate: (session) => {
			const hostId = remoteHostOf(session);
			if (hostId) forgetRemoteUnpin(hostId, session.id);
		},
		onSuccess: async (_data, session) => {
			await refreshAfterPin(queryClient, session);
		},
		onError: (error) => {
			console.error("Failed to pin session:", error);
		},
	});
}

export function useUnpinSession() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationKey: unpinSessionMutationKey,
		mutationFn: async (session: WorkspaceSession) => {
			// Pins are this sidebar's to remove even when the owning host is asleep,
			// offline, or no longer linked: the row leaves Pinned now and the host
			// is told whenever it answers.
			const hostId = remoteHostOf(session);
			if (hostId) return unpinRemoteSession(queryClient, hostId, session.id, session.pinnedAt);
			const { error, response } = await (session.hostId ? clientForSessionHost(session.hostId) : apiClient).DELETE("/api/v1/sessions/{sessionId}/pin", {
				params: { path: { sessionId: session.id } },
			});
			if (error) {
				const fallback = response ? `Failed to unpin session (${response.status})` : "Failed to unpin session";
				throw apiErrorException(error, fallback);
			}
		},
		onSuccess: async (_data, session) => {
			// A remote unpin refreshes its host itself, once the host has it.
			if (!remoteHostOf(session)) await refreshAfterPin(queryClient, session);
		},
		onError: (error) => {
			console.error("Failed to unpin session:", error);
		},
	});
}
