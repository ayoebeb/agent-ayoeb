import type { StandItem } from "../../renderer/lib/stand-model";
import type { ConversationMessage } from "./api";
import type { Wait } from "./voor-jou";

// Kaarten in een chat. Een kaart heeft antwoordknoppen ("Ja, geef door" / "Nee"), en die horen bij één
// vraag. Het bericht waar ze bij horen is bekend: de kaart onthoudt de beurt van de chat waarin hij is
// geschreven (sourceTurnId). Alleen dan staan de knoppen onder dat bericht, met de titel van de kaart.
// Is dat niet zeker (geen beurt bekend, of het bericht staat niet in beeld), dan is er alleen de kaart
// zelf, zonder knoppen: een tik opent hem, en daar staan de knoppen. Knoppen onder een bericht dat er
// niets mee te maken heeft, kunnen je iets laten goedkeuren wat je niet bedoelde.

export type ChatCard = {
	item: StandItem;
	/** Het bericht waar de kaart onder staat. Zonder: de kaart staat onderaan, zonder knoppen. */
	anchorId?: string;
	/** De kaart heeft keuzes, hoort zeker bij het bericht erboven en vraagt niet om "Weet je het zeker?": dan staan de knoppen erbij. */
	buttons: boolean;
};

/** Zo veel kaarten zonder vaste plek staan onderaan; de rest staat bij Voor jou. */
export const LOOSE_CARDS_SHOWN = 3;

/** Het bericht waar de beurt van een kaart mee eindigt: het laatste antwoord van de agent in die beurt. */
function anchorOf(messages: readonly ConversationMessage[], turnId: string): ConversationMessage | undefined {
	const turn = messages.filter((message) => message.turnId === turnId && message.text.trim() !== "");
	const replies = turn.filter((message) => message.role === "assistant");
	return (replies.length > 0 ? replies : turn).reduce<ConversationMessage | undefined>((last, message) => (!last || message.sequence > last.sequence ? message : last), undefined);
}

/**
 * De kaarten die op jou wachten en bij deze chat horen, elk met zijn plek. `messages` zijn de berichten
 * die op het scherm staan. De volgorde is die van Voor jou.
 */
export function cardsForChat(waits: readonly Wait[], sessionId: string, messages: readonly ConversationMessage[]): ChatCard[] {
	const cards: ChatCard[] = [];
	for (const wait of waits) {
		if (wait.type !== "item") continue;
		const item = wait.item;
		const writer = item.sourceSessionId || item.sessionId;
		// Een kaart van een andere chat is niet van deze chat, ook al staat hij bij dezelfde orchestrator.
		if (item.sessionId !== sessionId && writer !== sessionId) continue;
		const anchor = writer === sessionId && item.sourceTurnId ? anchorOf(messages, item.sourceTurnId) : undefined;
		cards.push({ item, anchorId: anchor?.id, buttons: Boolean(anchor) && item.options.length > 0 && !item.confirm });
	}
	return cards;
}
