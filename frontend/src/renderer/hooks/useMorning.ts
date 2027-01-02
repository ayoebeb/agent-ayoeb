import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";

export type MorningState = components["schemas"]["MorningResponse"];
export type MorningLevel = MorningState["level"];

export const morningQueryKey = ["assistant", "morning"] as const;

/** When the morning card comes and how often. The daemon is the source of truth. */
export function useMorning() {
	return useQuery({
		queryKey: morningQueryKey,
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/assistant/morning");
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		retry: 1,
		refetchInterval: 30_000,
	});
}

/** Change the time (empty is off) or how often the card comes. */
export function useMorningUpdate() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (body: { time?: string; level?: MorningLevel }) => {
			const { error } = await apiClient.PATCH("/api/v1/assistant/morning", { body });
			if (error) throw apiErrorException(error);
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: morningQueryKey }),
	});
}
