import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { ApiError } from "./api";
import { useAppSession } from "./session-context";
import { useLiveInterval } from "./tab-active";

// Het gebruik van de Claude- en Codex-accounts van je pc, en het wisselen van account.
// Dezelfde routes als het bureaubladprogramma; de pc beslist, de telefoon toont.

export type Account = components["schemas"]["AgentAccountResponse"];
export type LimitWindow = components["schemas"]["AgentAccountLimitWindow"];

const PATH = "/api/v1/agents/accounts";

export const PROVIDER_NAME: Record<Account["provider"], string> = { claude: "Claude", codex: "Codex" };

/** De accounts waarmee je ingelogd bent. Een oudere pc kent de route niet: dat is "geen accounts", geen fout. */
export function useAgentAccounts() {
	const { api } = useAppSession();
	const every = useLiveInterval(30_000);
	return useQuery({
		queryKey: ["agent-accounts"],
		queryFn: async (): Promise<Account[]> => {
			try {
				return (await api.get<{ accounts: Account[] }>(PATH)).accounts.filter((account) => account.signedIn && account.loggedIn);
			} catch (error) {
				if (error instanceof ApiError && (error.status === 404 || error.status === 501)) return [];
				throw error;
			}
		},
		refetchInterval: every,
		networkMode: "always",
	});
}

/** Maakt een account de standaard voor nieuwe sessies van zijn soort. */
export function useSwitchAccount() {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (accountId: string) => api.post(`${PATH}/${encodeURIComponent(accountId)}/default`),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: ["agent-accounts"] }),
	});
}

/** "Per 5 uur", "Per week": de naam van een limiet zoals je hem leest. */
export function windowName(window: Pick<LimitWindow, "id" | "label" | "durationMinutes">): string {
	const minutes = window.durationMinutes;
	if (minutes) {
		if (minutes % 10_080 === 0) return minutes === 10_080 ? "Per week" : `Per ${minutes / 10_080} weken`;
		if (minutes % 1440 === 0) return minutes === 1440 ? "Per dag" : `Per ${minutes / 1440} dagen`;
		if (minutes % 60 === 0) return `Per ${minutes / 60} uur`;
	}
	const text = `${window.id} ${window.label}`.toLowerCase();
	if (/week|7/.test(text)) return "Per week";
	if (/5\s*h|five|hour|uur/.test(text)) return "Per 5 uur";
	return window.label || "Limiet";
}

/** Het hoogste verbruik van een account: daar loop je het eerst tegenaan. */
export function highestUse(account: Pick<Account, "limits">): number | undefined {
	const windows = account.limits?.windows ?? [];
	return windows.length === 0 ? undefined : Math.round(Math.max(...windows.map((entry) => entry.usedPercent)));
}

export function accountName(account: Pick<Account, "provider" | "email">, index: number, same: number): string {
	return same > 1 ? `${PROVIDER_NAME[account.provider]}, account ${index + 1}` : PROVIDER_NAME[account.provider];
}

/** Wanneer de limiet weer vol is, als tekst: "Opnieuw vol om 18:00". */
export function resetText(window: Pick<LimitWindow, "resetsAt"> | undefined): string {
	if (!window?.resetsAt) return "";
	const date = new Date(window.resetsAt);
	if (Number.isNaN(date.getTime())) return "";
	const time = new Intl.DateTimeFormat("nl-NL", { hour: "2-digit", minute: "2-digit" }).format(date);
	const sameDay = date.toDateString() === new Date().toDateString();
	return sameDay ? `Opnieuw vol om ${time}` : `Opnieuw vol op ${new Intl.DateTimeFormat("nl-NL", { weekday: "long" }).format(date)} om ${time}`;
}
