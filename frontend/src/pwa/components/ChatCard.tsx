import { standItemKey } from "../../renderer/lib/stand-model";
import { useAnswering } from "../lib/answering";
import type { ChatCard as Placed } from "../lib/chat-cards";
import { senderName } from "../lib/labels";
import { useNav } from "../lib/nav";
import { Icon } from "./Icon";

/**
 * Een kaart in een chat: zijn titel (een tik opent de hele kaart) en, als het zeker is dat ze bij het
 * bericht erboven horen, zijn antwoordknoppen. Zonder knoppen antwoord je op de kaart zelf.
 */
export function ChatCard({ card }: { card: Placed }) {
	const nav = useNav();
	const { ask } = useAnswering();
	const { item } = card;
	return (
		<div aria-label={`Kaart: ${item.title}`} className="pwa-cc" role="group">
			<button className="pwa-cc-h" onClick={() => nav.openItem(standItemKey(item))} type="button">
				<span className="pwa-cc-t">
					<small>Kaart van {senderName(item)}</small>
					<b>{item.title}</b>
				</span>
				<Icon name="go" small />
			</button>
			{card.buttons ? (
				<div aria-label={`Antwoord op: ${item.title}`} className="pwa-chips" role="group">
					{item.options.map((option, index) => (
						<button className="pwa-chip" data-p={option.recommended || undefined} key={option.label} onClick={() => ask(item, { kind: "option", option: index }, { label: option.label })} type="button">
							{option.label}
						</button>
					))}
				</div>
			) : null}
		</div>
	);
}
