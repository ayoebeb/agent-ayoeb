import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";

export type DiskReportState = components["schemas"]["DiskReportState"];
export type DiskReport = components["schemas"]["DiskReport"];
export type DiskReportWorktree = components["schemas"]["DiskReportWorktree"];

export const diskReportQueryKey = ["disk-report"];
const runningPollMs = 1_500;

/**
 * The daemon's read-only disk report. Reading it never starts a measurement;
 * only `measure` does.
 */
export function useDiskReport() {
	const queryClient = useQueryClient();
	const query = useQuery<DiskReportState>({
		queryKey: diskReportQueryKey,
		refetchInterval: (current) => (current.state.data?.running ? runningPollMs : false),
		queryFn: async ({ signal }): Promise<DiskReportState> => {
			const { data, error } = await apiClient.GET("/api/v1/disk-report", { signal });
			if (error || !data) throw apiErrorException(error);
			return data;
		},
	});
	const change = useMutation({
		mutationFn: async (action: "measure" | "cancel"): Promise<DiskReportState> => {
			const { data, error } =
				action === "measure" ? await apiClient.POST("/api/v1/disk-report") : await apiClient.DELETE("/api/v1/disk-report");
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		onSuccess: (state) => queryClient.setQueryData(diskReportQueryKey, state),
	});
	return {
		state: query.data,
		loading: query.isLoading,
		busy: change.isPending,
		/** A measure or cancel that failed. */
		actionError: change.error?.message ?? null,
		/** The report could not be read, which nobody asked for just now. */
		loadError: query.error?.message ?? null,
		measure: () => change.mutate("measure"),
		cancel: () => change.mutate("cancel"),
	};
}
