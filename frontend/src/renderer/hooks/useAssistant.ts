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
 * A short fingerprint of what is being handed over. The id of an attempt belongs to
 * this content: a capture that was changed (other text, another photo) is a new
 * capture with a new id, so it is never taken for a repeat of the old one.
 */
export function captureKey(text: string, attachments: { mimeType?: string; data: string }[]): string {
	const hash = (value: string, seed: number): string => {
		let h = seed >>> 0;
		for (let i = 0; i < value.length; i++) {
			h = Math.imul(h ^ value.charCodeAt(i), 16777619) >>> 0;
		}
		return h.toString(36);
	};
	const parts = [text, ...attachments.map((a) => `${a.mimeType ?? ""}|${a.data}`)];
	return parts.map((p) => `${p.length}:${hash(p, 2166136261)}:${hash(p, 40503)}`).join("/");
}

/**
 * Hand the assistant a line or photos to file. The id stays the same until the
 * capture has arrived, so sending again after a lost answer never reaches the
 * assistant twice.
 */
export function useAssistantCapture() {
	const attempt = useRef<{ key: string; id: string } | null>(null);
	return useMutation({
		mutationFn: async (input: { text: string; attachments: { mimeType: string; data: string }[] }) => {
			const key = captureKey(input.text, input.attachments);
			// The same content keeps its id until it arrived; changed content gets a new one.
			if (attempt.current?.key !== key) attempt.current = { key, id: `pc-${crypto.randomUUID()}` };
			const { data, error } = await apiClient.POST("/api/v1/assistant/capture", {
				body: {
					id: attempt.current.id,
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
