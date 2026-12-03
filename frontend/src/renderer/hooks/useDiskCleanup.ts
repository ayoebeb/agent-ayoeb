import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";

export type DiskCleanupState = components["schemas"]["DiskCleanupState"];
export type DiskCleanupPlan = components["schemas"]["DiskCleanupPlan"];
export type DiskCleanupKind = components["schemas"]["DiskCleanupItem"]["kind"];

export const diskCleanupQueryKey = ["disk-cleanup"];
const runningPollMs = 1_500;

type Action = { type: "plan" } | { type: "apply"; planId: string } | { type: "cancel"; operation: string };

/**
 * The daemon's disk cleanup. Reading it starts nothing: `plan` is a dry run, and
 * only `apply` removes, and only the named plan's items.
 */
export function useDiskCleanup() {
	const queryClient = useQueryClient();
	const query = useQuery<DiskCleanupState>({
		queryKey: diskCleanupQueryKey,
		refetchInterval: (current) => (current.state.data?.running ? runningPollMs : false),
		queryFn: async ({ signal }): Promise<DiskCleanupState> => {
			const { data, error } = await apiClient.GET("/api/v1/disk-cleanup", { signal });
			if (error || !data) throw apiErrorException(error);
			return data;
		},
	});
	const change = useMutation({
		mutationFn: async (action: Action): Promise<DiskCleanupState> => {
			const { data, error } =
				action.type === "plan"
					? await apiClient.POST("/api/v1/disk-cleanup")
					: action.type === "apply"
						? await apiClient.POST("/api/v1/disk-cleanup/apply", { body: { planId: action.planId } })
						: await apiClient.DELETE("/api/v1/disk-cleanup", { params: { query: { operation: action.operation } } });
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		onSuccess: (state) => queryClient.setQueryData(diskCleanupQueryKey, state),
		// A refused apply (expired, already applied) leaves the shown plan stale.
		onError: () => void queryClient.invalidateQueries({ queryKey: diskCleanupQueryKey }),
	});
	return {
		state: query.data,
		loading: query.isLoading,
		busy: change.isPending,
		actionError: change.error?.message ?? null,
		plan: () => change.mutate({ type: "plan" }),
		apply: (planId: string) => change.mutate({ type: "apply", planId }),
		cancel: (operation: string) => change.mutate({ type: "cancel", operation }),
	};
}
