import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { useRef } from "react";
import { ApiError, describeError } from "./api";
import { useAppSession } from "./session-context";
import { useLiveInterval } from "./tab-active";
import { newId } from "./uuid";

export type AssistantState = components["schemas"]["AssistantResponse"];

export const ASSISTANT_KEY = ["assistant"] as const;

/** Je assistent: aan of uit, wat hij vandaag deed en wat hij onthoudt. Ververst rustig, de pc blijft de baas. */
export function useAssistant() {
	const { api } = useAppSession();
	const every = useLiveInterval(30_000);
	return useQuery({
		queryKey: ASSISTANT_KEY,
		queryFn: () => api.get<AssistantState>("/api/v1/assistant"),
		refetchInterval: every,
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

export type CaptureResult = components["schemas"]["AssistantCaptureResponse"];

/** Zo veel foto's gaan er in één keer naar je assistent, en zo groot mag een foto zijn (de pc weigert meer). */
export const MAX_CAPTURE_PHOTOS = 4;
export const MAX_CAPTURE_PHOTO_BYTES = 6 * 1024 * 1024;

/** Wat er misging bij het doorgeven, in gewone woorden. Je tekst en je foto's staan nog in het vak, dus er is niets kwijt. */
export function captureFailureLine(failure: unknown): string {
	if (isStarting(failure)) return "Je assistent is nog niet klaar. Je tekst blijft hier staan; probeer het zo nog eens.";
	if (failure instanceof ApiError && (failure.isOffline || failure.isUnauthorized || failure.isLockedOut)) return `${describeError(failure)} Je tekst blijft hier staan.`;
	if (failure instanceof ApiError && failure.code?.startsWith("ASSISTANT_")) return `${describeError(failure)} Je tekst blijft hier staan.`;
	return "Doorgeven is niet gelukt. Je tekst blijft hier staan; probeer het zo nog eens.";
}

/**
 * De chat van je assistent wordt net gestart: de pc zegt dan "nog niet klaar". Dat is geen fout van jou: het bericht wacht en gaat
 * vanzelf weg zodra de chat klaar is, met hetzelfde nummer. Na `waitMs` is het een gewone fout met Opnieuw.
 */
export const STARTING_CODES: ReadonlySet<string> = new Set(["ASSISTANT_NOT_READY", "CHAT_CONTROLLER_NOT_READY"]);
export const startupTiming = { retryMs: 2_000, waitMs: 30_000 };
export const isStarting = (failure: unknown): boolean => failure instanceof ApiError && failure.code !== undefined && STARTING_CODES.has(failure.code);

/** De naam van het bewaarde concept van wat je wilt vastleggen. */
export const CAPTURE_DRAFT_KEY = "assistant-capture";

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
 * Iets doorgeven aan je assistent: een regel, een foto of allebei. Elke poging heeft een eigen
 * nummer dat blijft staan tot het is aangekomen, zodat een antwoord dat verloren ging nooit
 * twee keer bij je assistent aankomt.
 */
export function useAssistantCapture() {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	const attempt = useRef<{ key: string; id: string } | undefined>(undefined);
	return useMutation({
		mutationFn: async ({ text, attachments }: { text: string; attachments: { mimeType?: string; data: string }[] }) => {
			const key = captureKey(text, attachments);
			// The same content keeps its id until it arrived; changed content gets a new one.
			if (attempt.current?.key !== key) attempt.current = { key, id: `tel-${newId()}` };
			const body = { id: attempt.current.id, source: "phone", ...(text ? { text } : {}), ...(attachments.length ? { attachments } : {}) };
			const result = await api.post<CaptureResult>("/api/v1/assistant/capture", body, attachments.length ? { "X-AO-Attachment-Upload": "1" } : undefined);
			attempt.current = undefined;
			return result;
		},
		// Het bericht staat nu in de chat van je assistent: haal die meteen op, zodat het er staat als het vak leeg is.
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["conversation"] }),
	});
}

/** De chat van je assistent, als die er is. Het tabblad vraagt het zelf; elders (een rij in Chats, Voor jou) is het om te weten dat deze chat het tabblad is. Geen eigen verversing. */
export function useAssistantSessionId(): string | undefined {
	const { api } = useAppSession();
	return useQuery({
		queryKey: ASSISTANT_KEY,
		queryFn: () => api.get<AssistantState>("/api/v1/assistant"),
		staleTime: 60_000,
		retry: false,
		networkMode: "always",
	}).data?.sessionId;
}

/** De regel over het gebruik van vandaag, in gewone woorden. */
export function usageLine(state: AssistantState): string {
	const { automatic, owner, cap } = state.use;
	const own = automatic === 0 ? "niets uit zichzelf" : `${automatic} van ${cap} keer uit zichzelf`;
	return owner === 0 ? `Vandaag: ${own}.` : `Vandaag: ${own}, ${owner} keer op jouw vraag.`;
}
