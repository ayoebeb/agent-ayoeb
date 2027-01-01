import { useQuery } from "@tanstack/react-query";
import type { StandItem } from "../../renderer/lib/stand-model";
import type { ConversationMessage, ConversationSnapshot } from "./api";
import { sessionPath } from "./queries";
import { useAppSession } from "./session-context";

// De uitleg achter een kaart: wat de orchestrator in de chat schreef toen hij de kaart zette. Het bureaubladprogramma leest
// hem uit dezelfde beurt van de chat (useStandExplanation); hier komt hij uit hetzelfde gesprek van je pc.

export type Explanation = { status: "loading" } | { status: "missing" } | { status: "found"; text: string };

/** Zo veel berichten per keer, en zo vaak verder terug zoeken voordat het opgeeft. */
const PAGE = 80;
const MAX_PAGES = 10;

/**
 * Het antwoord van de agent in één beurt, als markdown. Is de beurt klaar, dan is dat zijn laatste antwoord; loopt hij nog, dan het
 * antwoord dat er al stond toen de kaart werd geschreven (`at`), of anders het eerste.
 */
export function explanationOf(messages: readonly ConversationMessage[], turnId: string, at: number): string {
	const replies = messages.filter((message) => message.turnId === turnId && message.role === "assistant" && message.text.trim() !== "").sort((a, b) => a.sequence - b.sequence);
	const last = replies.at(-1);
	if (!last) return "";
	if (!last.streaming) return last.text.trim();
	const before = replies.filter((message) => Date.parse(message.createdAt) <= at);
	return (before.at(-1) ?? replies[0]!).text.trim();
}

/** Ligt de hele beurt binnen wat is opgehaald? Dat is zo als er iets van een oudere beurt voor staat, of als er niets ouders is. */
function turnIsWhole(messages: readonly ConversationMessage[], turnId: string, hasMoreBefore: boolean): boolean {
	const mine = messages.filter((message) => message.turnId === turnId);
	if (mine.length === 0) return !hasMoreBefore;
	const first = Math.min(...mine.map((message) => message.sequence));
	return !hasMoreBefore || messages.some((message) => message.turnId !== turnId && message.sequence < first);
}

/** De uitleg van een kaart, of dat hij er (nog) niet is. Een kaart zonder beurt (een terminal, of van vóór het bijhouden) heeft geen uitleg. */
export function useExplanation(item: StandItem): Explanation {
	const { api } = useAppSession();
	const sessionId = item.sourceSessionId || item.sessionId;
	const turnId = item.sourceTurnId;
	const at = Date.parse(item.updatedAt);
	const query = useQuery({
		queryKey: ["explanation", sessionId, turnId, item.updatedAt],
		enabled: Boolean(turnId && sessionId),
		staleTime: 60_000,
		retry: false,
		networkMode: "always",
		queryFn: async (): Promise<string> => {
			let messages: ConversationMessage[] = [];
			let before: number | undefined;
			for (let page = 0; page < MAX_PAGES; page += 1) {
				const snapshot = await api.get<ConversationSnapshot>(`${sessionPath(sessionId)}/conversation`, { limit: PAGE, ...(before === undefined ? {} : { beforeSequence: before }) });
				messages = [...snapshot.messages, ...messages];
				if (turnIsWhole(messages, turnId!, snapshot.hasMoreBefore) || messages.length === 0) break;
				before = Math.min(...messages.map((message) => message.sequence));
			}
			return explanationOf(messages, turnId!, at);
		},
	});
	if (!turnId || !sessionId) return { status: "missing" };
	if (query.isPending) return { status: "loading" };
	if (query.isError || !query.data) return { status: "missing" };
	return { status: "found", text: query.data };
}
