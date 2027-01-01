import { useCallback, useEffect, useRef, useState } from "react";
import { DeckCard, Flyer, type DeckCardHandle, type Flight } from "../components/DeckCard";
import { SureSheet } from "../components/AnswerCard";
import { Icon } from "../components/Icon";
import { Page } from "../components/Page";
import { Skeleton } from "../components/Skeleton";
import { leftPlan, rightPlan, shortLabel } from "../lib/deck";
import { autoTitle } from "../lib/labels";
import { useNav } from "../lib/nav";
import { useDeck } from "../lib/use-deck";
import type { Wait } from "../lib/voor-jou";

/** Hoeveel kaarten je ziet liggen: die in je hand en twee erachter. */
const VISIBLE = 3;

const titleOf = (wait: Wait): string => (wait.type === "item" ? wait.item.title : autoTitle(wait.auto));

/**
 * Doorlopen: de kaarten die op jou wachten, één voor één. Rechts is doen (of de kaart openen, als een veeg niet genoeg is),
 * links is voor de volgende keer. Dezelfde dingen kunnen met de twee knoppen eronder en met de pijltjestoetsen.
 */
export function DeckPage() {
	const nav = useNav();
	const deck = useDeck();
	const handle = useRef<DeckCardHandle | null>(null);
	const { cards, loaded } = deck;
	// Kaarten die zijn weggegooid vliegen nog even door terwijl de volgende al te pakken is.
	const [flying, setFlying] = useState<{ id: number; key: string; gone: boolean; wait: Wait; side: "right" | "left"; flight: Flight }[]>([]);
	const nextFlight = useRef(0);
	const landed = useCallback((id: number) => setFlying((current) => current.filter((entry) => entry.id !== id)), []);
	const top = cards[0];
	// Komt een kaart terug (Ongedaan maken, of een mislukte verzending), dan verdwijnt zijn vlucht: een vlieger overleeft zijn eigen vlucht nooit.
	useEffect(() => {
		const present = new Set(cards.map((card) => card.key));
		setFlying((current) => {
			let changed = false;
			const next: typeof current = [];
			for (const entry of current) {
				if (!present.has(entry.key)) {
					if (!entry.gone) changed = true;
					next.push(entry.gone ? entry : { ...entry, gone: true });
				} else if (entry.gone) changed = true;
				else next.push(entry);
			}
			return changed ? next : current;
		});
	}, [cards]);
	// De eerste kaart krijgt de aandacht van Page zelf; daarna volgt die de kaart die bovenaan komt.
	const started = useRef(false);
	useEffect(() => {
		if (top) started.current = true;
	}, [top]);

	const position = Math.min(deck.handled + 1, deck.total);
	const right = top ? rightPlan(top.wait) : undefined;
	const left = top ? leftPlan(top.wait) : undefined;
	const rightName = right ? (right.kind === "answer" ? `${right.label}, versturen` : right.label) : "";

	return (
		<Page label="Doorlopen" scroll={false} title="Doorlopen">
			<div
				className="pwa-dk"
				data-end={loaded && !top ? "" : undefined}
				onKeyDown={(event) => {
					if (event.altKey || event.ctrlKey || event.metaKey || (event.target as Element).closest("input, textarea, select")) return;
					if (event.key === "ArrowRight") handle.current?.trigger("right");
					else if (event.key === "ArrowLeft") handle.current?.trigger("left");
					else return;
					event.preventDefault();
				}}
			>
				{!loaded ? (
					<Skeleton />
				) : (
					<>
						<p aria-hidden="true" className="pwa-dk-pos">
							{top ? `${position} van ${deck.total}` : "\u00a0"}
						</p>
						<div className="pwa-dk-stack">
							{flying.map((entry) => (
								<div aria-hidden="true" className="pwa-dk-slot" data-flying key={entry.id}>
									<Flyer flight={entry.flight} now={deck.now} onDone={() => landed(entry.id)} side={entry.side} wait={entry.wait} />
								</div>
							))}
							{cards.slice(0, VISIBLE).map((card, index) => (
								<div className="pwa-dk-slot" data-i={index} key={card.key}>
									<DeckCard
										announce={started.current}
										gone={card.gone}
										handle={handle}
										index={index}
										now={deck.now}
										onFlown={(side, flight) => {
											const sent = deck.perform(card.wait, side);
											if (sent) setFlying((current) => [...current, { id: nextFlight.current++, key: card.key, gone: false, wait: card.wait, side, flight }]);
											return sent;
										}}
										onHold={deck.hold}
										onOpen={() => deck.open(card.wait)}
										onSwipe={(side) => deck.decide(card.wait, side)}
										position={position}
										total={deck.total}
										wait={card.wait}
									/>
								</div>
							))}
						</div>
						{top ? (
							<>
								<div className="pwa-dk-ops">
									<button aria-label={`${left!.label}: ${titleOf(top.wait)}`} className="pwa-dk-bt" data-side="left" disabled={top.gone} onClick={() => handle.current?.trigger("left")} type="button">
										<Icon name="clock" />
										<span>{left!.label}</span>
									</button>
									<button aria-label={`${rightName}: ${titleOf(top.wait)}`} className="pwa-dk-bt" data-p data-side="right" disabled={top.gone} onClick={() => handle.current?.trigger("right")} type="button">
										<Icon name={right!.kind === "answer" ? "check" : "go"} />
										<span>{shortLabel(right!.label)}</span>
									</button>
								</div>
								<button className="pwa-dk-all" onClick={() => deck.open(top.wait)} type="button">
									Hele kaart bekijken
								</button>
							</>
						) : (
							<>
								{/* Dezelfde plek als de knoppen, onzichtbaar: zo blijft de stapel waar hij was en kan de laatste kaart er nog vanaf vliegen. */}
								<div aria-hidden="true" className="pwa-dk-ops" data-idle>
									<span className="pwa-dk-bt" />
									<span className="pwa-dk-bt" />
								</div>
								<span aria-hidden="true" className="pwa-dk-all" data-idle>
									&nbsp;
								</span>
								<div className="pwa-dk-end" role="status">
									<h2>{deck.handled === 0 ? "Niets wacht op jou." : deck.summary.title}</h2>
									{deck.summary.note && deck.handled > 0 ? <p className="pwa-small">{deck.summary.note}</p> : null}
									<button className="pwa-bt" data-p onClick={nav.back} type="button">
										Terug naar Voor jou
									</button>
								</div>
							</>
						)}
					</>
				)}
			</div>
			{deck.confirming ? (
				<SureSheet
					item={deck.confirming.item}
					label={deck.confirming.label}
					onClose={deck.clearConfirming}
					onYes={() => {
						// De kaart vliegt dan niet: hij is meteen weg, en "Ongedaan maken" staat bovenaan.
						if (deck.confirming) deck.confirmed(deck.confirming);
					}}
				/>
			) : null}
		</Page>
	);
}
