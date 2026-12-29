import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import type { StandAutoItem } from "../../renderer/lib/stand-model";
import { useAppSession } from "./session-context";
import { useLiveInterval } from "./tab-active";

// The switch-or-wait question for sessions stopped on an account's usage limit.
// The phone asks the same routes as the desktop dialog and uses its words (the
// wording is copied, not imported, so the phone does not carry the whole desktop
// language file; limit-prompts.test.ts keeps both in step).

export type LimitPrompt = components["schemas"]["UsageLimitPrompt"];
export type LimitOption = components["schemas"]["UsageLimitPromptOption"];

const PATH = "/api/v1/agents/accounts/limit-prompts";

/** The words of the desktop's Stand card for this item (stand.auto.usagePrompt). */
export const usagePromptTitle = (limit: string) => `Limiet bereikt (${limit}): wissel van account of wacht`;
/** The desktop card's second part (stand.auto.resumes), given a clock time. */
export const resumesAt = (time: string) => `gaat door om ${time}`;
export const SWITCH_TO = "Wissel naar";
export const WAIT_FOR_RESET = "Wacht tot de limiet weer vol is";
export const switchToLabel = (account: string) => `Wissel naar ${account}`;

/** An item that asks for the person's choice here, not in a chat. */
export const isUsagePrompt = (item: Pick<StandAutoItem, "kind">) => item.kind === "usage_prompt";

/** Whether an automatic item has a chat to open. One without never offers "Open chat". */
export const hasChat = (item: Pick<StandAutoItem, "sessionId">) => item.sessionId.trim().length > 0;

/** The clock time of a reset, like the desktop card ("14:30"), or undefined when there is none. */
export function resetClock(value: string | null | undefined): string | undefined {
	if (!value) return undefined;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return undefined;
	return new Intl.DateTimeFormat("nl-NL", { hour: "2-digit", minute: "2-digit" }).format(date);
}

/** The open questions of the PC. The list leaves out one whose sessions moved on or that has no other account to offer. */
export function useLimitPrompts(enabled: boolean) {
	const { api } = useAppSession();
	const every = useLiveInterval(15_000);
	return useQuery({
		queryKey: ["limit-prompts"],
		queryFn: async () => (await api.get<{ prompts: LimitPrompt[] }>(PATH)).prompts,
		enabled,
		refetchInterval: every,
		networkMode: "always",
	});
}

/** Switch the stopped sessions to another account, or wait for the reset. */
export function useLimitPromptActions() {
	const { api } = useAppSession();
	const queryClient = useQueryClient();
	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: ["limit-prompts"] });
		void queryClient.invalidateQueries({ queryKey: ["stand"] });
	};
	const path = (promptId: string, action: "switch" | "wait") => `${PATH}/${encodeURIComponent(promptId)}/${action}`;
	return {
		switchTo: useMutation({
			mutationFn: ({ promptId, accountId }: { promptId: string; accountId: string }) => api.post(path(promptId, "switch"), { accountId }),
			onSettled: refresh,
		}),
		wait: useMutation({
			mutationFn: (promptId: string) => api.post(path(promptId, "wait")),
			onSettled: refresh,
		}),
	};
}
