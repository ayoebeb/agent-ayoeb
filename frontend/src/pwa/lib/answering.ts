import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { standItemKey, type StandData, type StandItem } from "../../renderer/lib/stand-model";
import type { PreparedImage } from "./images";
import { standPath } from "./queries";
import { NOT_REACHABLE, useReach } from "./reach";
import { useAppSession } from "./session-context";
import { showToast } from "./toast";
import { holdSend, NotSent } from "./undo-send";

export type Answer = { kind: "option"; option: number } | { kind: "done" } | { kind: "text"; text: string };

/**
 * Antwoorden op kaarten. Een antwoord wacht 5 seconden met "Ongedaan maken" (zie undo-send).
 * Is je pc niet bereikbaar, dan gaat er niets weg en zegt een melding dat ook.
 */
export function useAnswering() {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	const { online } = useReach();
	const refresh = useCallback(() => queryClient.invalidateQueries({ queryKey: ["stand"] }), [queryClient]);

	const ask = useCallback(
		(item: StandItem, answer: Answer, { label, photos = [], done, onUndo, onFail, message, spoken }: { label: string; photos?: PreparedImage[]; done?: () => void; onUndo?: () => void; onFail?: () => void; message?: string; spoken?: string }): boolean => {
			if (!online) {
				showToast(NOT_REACHABLE, { tone: "error" });
				return false;
			}
			const attachments = photos.map(({ mimeType, data }) => ({ mimeType, data }));
			const photoText = photos.length === 0 ? "" : photos.length === 1 ? "1 foto" : `${photos.length} foto's`;
			const key = standItemKey(item);
			const post = async () => {
				await api.post(standPath(item, "answer"), { ...answer, ...(attachments.length ? { attachments } : {}), revision: item.revision }, attachments.length ? { "X-AO-Attachment-Upload": "1" } : undefined);
				done?.();
				await refresh();
			};
			holdSend({
				key,
				label: [label, photoText].filter(Boolean).join(" met "),
				send: post,
				message,
				spoken,
				onUndo,
				onFail,
				// "Opnieuw": eerst de Stand opnieuw ophalen. Is de vraag intussen veranderd of afgehandeld, dan gaat dit antwoord
				// niet meer weg (het zou op een oude vraag slaan) en zegt een melding het.
				resend: async () => {
					await queryClient.refetchQueries({ queryKey: ["stand"] });
					const now = queryClient.getQueryData<StandData>(["stand"])?.items.find((entry) => standItemKey(entry) === key);
					if (!now) throw new NotSent("Deze vraag is al afgehandeld, dus je antwoord is niet verstuurd.");
					if (now.revision !== item.revision) throw new NotSent("De vraag is veranderd. Je antwoord is niet verstuurd: lees de nieuwe vraag en antwoord opnieuw.");
					await post();
				},
			});
			return true;
		},
		[api, online, refresh],
	);

	/** "Later": je zegt dat de kaart nog nodig is, en hij schuift naar beneden. */
	const later = useCallback(
		async (item: StandItem): Promise<boolean> => {
			if (!online) {
				showToast(NOT_REACHABLE, { tone: "error" });
				return false;
			}
			try {
				await api.post(standPath(item, "keep"), { revision: item.revision });
				await refresh();
				showToast("Voor later bewaard");
				return true;
			} catch {
				showToast("Dat is niet gelukt. Probeer het opnieuw.", { tone: "error" });
				return false;
			}
		},
		[api, online, refresh],
	);

	/**
	 * "Volgende keer" uit Doorlopen: net als "Later", maar het wacht 5 seconden met "Ongedaan maken", zoals een antwoord.
	 * De kaart komt de volgende dag vanzelf terug (zie isSetAside). Is je pc niet bereikbaar, dan gaat er niets weg.
	 */
	const postpone = useCallback(
		(item: StandItem, { onUndo, onFail }: { onUndo?: () => void; onFail?: () => void } = {}): boolean => {
			if (!online) {
				showToast(NOT_REACHABLE, { tone: "error" });
				return false;
			}
			const post = async () => {
				await api.post(standPath(item, "keep"), { revision: item.revision });
				await refresh();
			};
			const key = standItemKey(item);
			holdSend({
				key,
				label: "Volgende keer",
				message: "Volgende keer",
				spoken: `Voor de volgende keer bewaard: ${item.title}`,
				send: post,
				onUndo,
				onFail,
				// "Opnieuw": is de kaart intussen veranderd of afgehandeld, dan is bewaren niet meer wat je bedoelde.
				resend: async () => {
					await queryClient.refetchQueries({ queryKey: ["stand"] });
					const now = queryClient.getQueryData<StandData>(["stand"])?.items.find((entry) => standItemKey(entry) === key);
					if (!now) throw new NotSent("Deze kaart is al afgehandeld, dus er is niets bewaard.");
					if (now.revision !== item.revision) throw new NotSent("De kaart is veranderd, dus er is niets bewaard. Lees hem opnieuw.");
					await post();
				},
			});
			return true;
		},
		[api, online, refresh, queryClient],
	);

	/** Haalt een kaart weg die op iemand anders wacht. */
	const dismiss = useCallback(
		async (item: StandItem): Promise<boolean> => {
			if (!online) {
				showToast(NOT_REACHABLE, { tone: "error" });
				return false;
			}
			try {
				await api.post(standPath(item, "dismiss"), { revision: item.revision });
				await refresh();
				return true;
			} catch {
				showToast("Dat is niet gelukt. Probeer het opnieuw.", { tone: "error" });
				return false;
			}
		},
		[api, online, refresh],
	);

	return { ask, later, postpone, dismiss };
}
