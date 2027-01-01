import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { useAppSession } from "./session-context";

export type AssistantState = components["schemas"]["AssistantResponse"];

export const ASSISTANT_KEY = ["assistant"] as const;

/** Je assistent: aan of uit, wat hij vandaag deed en wat hij onthoudt. Ververst rustig, de pc blijft de baas. */
export function useAssistant() {
	const { api } = useAppSession();
	return useQuery({
		queryKey: ASSISTANT_KEY,
		queryFn: () => api.get<AssistantState>("/api/v1/assistant"),
		refetchInterval: 30_000,
		networkMode: "always",
	});
}

/** De vier dingen die je vanaf je telefoon met je assistent doet. Elk antwoord van de pc vervangt wat de telefoon liet zien. */
export function useAssistantActions() {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	const keep = (state: AssistantState) => queryClient.setQueryData(ASSISTANT_KEY, state);
	return {
		turn: useMutation({
			mutationFn: (enabled: boolean) => api.send<AssistantState>("PUT", "/api/v1/assistant", { enabled }),
			onSuccess: keep,
		}),
		forget: useMutation({
			mutationFn: (id: string) => api.send<AssistantState>("DELETE", `/api/v1/assistant/notes/${encodeURIComponent(id)}`),
			onSuccess: keep,
		}),
		forgetAll: useMutation({
			mutationFn: () => api.send<AssistantState>("DELETE", "/api/v1/assistant/notes"),
			onSuccess: keep,
		}),
	};
}

/** De regel over het gebruik van vandaag, in gewone woorden. */
export function usageLine(state: AssistantState): string {
	const { automatic, owner, cap } = state.use;
	const own = automatic === 0 ? "niets uit zichzelf" : `${automatic} van ${cap} keer uit zichzelf`;
	return owner === 0 ? `Vandaag: ${own}.` : `Vandaag: ${own}, ${owner} keer op jouw vraag.`;
}
