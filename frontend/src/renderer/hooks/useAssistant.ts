import { useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";

export type AssistantState = components["schemas"]["AssistantResponse"];
export type AssistantChange = components["schemas"]["UpdateAssistantRequest"];

export const assistantQueryKey = ["assistant"] as const;

/** The personal assistant's switch, settings, use of the day and what it remembers. */
export function useAssistant() {
	return useQuery({
		queryKey: assistantQueryKey,
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/assistant");
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		retry: 1,
		refetchInterval: 30_000,
	});
}

/** The owner's changes. Each one re-reads the state: the daemon is the source of truth. */
export function useAssistantActions() {
	const queryClient = useQueryClient();
	const refresh = () => queryClient.invalidateQueries({ queryKey: assistantQueryKey });

	const update = useMutation({
		mutationFn: async (body: AssistantChange) => {
			const { data, error } = await apiClient.PUT("/api/v1/assistant", { body });
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		onSuccess: refresh,
	});
	const editNote = useMutation({
		mutationFn: async (input: { id: string; text: string }) => {
			const { error } = await apiClient.PATCH("/api/v1/assistant/notes/{noteId}", {
				params: { path: { noteId: input.id } },
				body: { text: input.text },
			});
			if (error) throw apiErrorException(error);
		},
		onSuccess: refresh,
	});
	const forgetNote = useMutation({
		mutationFn: async (id: string) => {
			const { error } = await apiClient.DELETE("/api/v1/assistant/notes/{noteId}", {
				params: { path: { noteId: id } },
			});
			if (error) throw apiErrorException(error);
		},
		onSuccess: refresh,
	});
	const forgetAll = useMutation({
		mutationFn: async () => {
			const { error } = await apiClient.DELETE("/api/v1/assistant/notes");
			if (error) throw apiErrorException(error);
		},
		onSuccess: refresh,
	});

	return { update, editNote, forgetNote, forgetAll };
}

/**
 * Hand the assistant a line or photos to file. The id stays the same until the
 * capture has arrived, so sending again after a lost answer never reaches the
 * assistant twice.
 */
export function useAssistantCapture() {
	const attempt = useRef<string | null>(null);
	return useMutation({
		mutationFn: async (input: { text: string; attachments: { mimeType: string; data: string }[] }) => {
			attempt.current ??= `pc-${crypto.randomUUID()}`;
			const { data, error } = await apiClient.POST("/api/v1/assistant/capture", {
				body: {
					id: attempt.current,
					source: "desktop",
					...(input.text ? { text: input.text } : {}),
					...(input.attachments.length ? { attachments: input.attachments } : {}),
				},
				headers: input.attachments.length ? { "X-AO-Attachment-Upload": "1" } : undefined,
			});
			if (error || !data) throw apiErrorException(error);
			attempt.current = null;
			return data;
		},
	});
}
