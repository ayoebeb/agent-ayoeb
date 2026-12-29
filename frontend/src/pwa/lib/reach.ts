import { useQuery } from "@tanstack/react-query";
import { usePhoneOnline } from "./app-notices";
import { usePcOnline } from "./queries";

/**
 * Of je pc bereikbaar is, en sinds wanneer wat je ziet niet meer ververst is.
 * "Onbekend" (het eerste antwoord is er nog niet) telt als bereikbaar: dan proberen we het gewoon.
 */
export function useReach(): { online: boolean; phoneOnline: boolean; staleSince: number | undefined } {
	const phoneOnline = usePhoneOnline();
	const pc = usePcOnline();
	// Geen eigen verzoek: alleen lezen wanneer de Stand voor het laatst binnenkwam.
	const stand = useQuery({ queryKey: ["stand"], enabled: false, networkMode: "always" });
	const online = phoneOnline && pc !== false;
	return { online, phoneOnline, staleSince: online ? undefined : stand.dataUpdatedAt || undefined };
}

export const NOT_REACHABLE = "Je pc is niet bereikbaar. Er is niets verstuurd.";
