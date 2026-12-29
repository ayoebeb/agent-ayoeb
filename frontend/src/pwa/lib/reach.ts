import { useQueryClient } from "@tanstack/react-query";
import { usePhoneOnline } from "./app-notices";
import { usePcOnline } from "./queries";

/**
 * Of je pc bereikbaar is, en sinds wanneer wat je ziet niet meer ververst is.
 * "Onbekend" (het eerste antwoord is er nog niet) telt als bereikbaar: dan proberen we het gewoon.
 */
export function useReach(): { online: boolean; phoneOnline: boolean; staleSince: number | undefined } {
	const phoneOnline = usePhoneOnline();
	const pc = usePcOnline();
	const queryClient = useQueryClient();
	const online = phoneOnline && pc !== false;
	// Geen tweede waarnemer van de Stand (die zou de opties van de echte vraag kunnen overschrijven):
	// alleen de cache lezen, en alleen als je pc niet bereikbaar is.
	const staleSince = online ? undefined : queryClient.getQueryState(["stand"])?.dataUpdatedAt || undefined;
	return { online, phoneOnline, staleSince };
}

export const NOT_REACHABLE = "Je pc is niet bereikbaar. Er is niets verstuurd.";
