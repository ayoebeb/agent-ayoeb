import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAnswering } from "./answering";
import { autoTitle } from "./labels";
import { finishText, leftPlan, rightPlan, shortLabel, type Tally } from "./deck";
import { useNav } from "./nav";
import { NOT_REACHABLE, useReach } from "./reach";
import { showToast } from "./toast";
import { UNDO_MS } from "./undo-send";
import { useVoorJou } from "./use-voor-jou";
import { isSetAside, type Wait } from "./voor-jou";
import type { StandItem } from "../../renderer/lib/stand-model";

/** Een kaart in het stapeltje. `gone`: hij is intussen op de pc afgehandeld, maar ligt nog in je hand. */
export type DeckCard = { key: string; wait: Wait; gone: boolean };

export type Confirming = { key: string; item: StandItem; option: number; label: string };

/**
 * De stand van Doorlopen. De volgorde is die van Voor jou op het moment dat je begon; wat er later bij komt gaat achteraan.
 * Wat op de pc verandert verschuift alleen de rest: de kaart die je vasthoudt blijft waar hij is.
 * Wat je doet gaat via dezelfde dingen als een kaart zelf (`useAnswering`: 5 seconden Ongedaan maken, dezelfde foutregel).
 */
export function useDeck() {
	const voor = useVoorJou();
	const { model, find, now } = voor;
	const nav = useNav();
	const { online } = useReach();
	const { ask, postpone } = useAnswering();
	const waits = model.waits;

	const [order, setOrder] = useState<string[]>(() => waits.map((wait) => wait.key));
	const known = useMemo(() => new Set(order), [order]);
	useEffect(() => {
		const fresh = waits.filter((wait) => !known.has(wait.key)).map((wait) => wait.key);
		if (fresh.length > 0) setOrder((current) => [...current, ...fresh.filter((key) => !current.includes(key))]);
	}, [waits, known]);

	const byKey = useMemo(() => new Map(waits.map((wait) => [wait.key, wait])), [waits]);
	const lastSeen = useRef(new Map<string, Wait>());
	for (const wait of waits) lastSeen.current.set(wait.key, wait);

	/** Wat de eigenaar in deze ronde met een kaart deed en nog kan terugdraaien. */
	const [tally, setTally] = useState<ReadonlyMap<string, Tally>>(() => new Map());
	/** Kaarten die hij opende om zelf af te maken; of ze gedaan zijn blijkt als ze van Voor jou weg zijn. */
	const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
	const [holding, setHolding] = useState<string>();
	const [confirming, setConfirming] = useState<Confirming>();

	const mark = useCallback((key: string, kind: Tally) => setTally((current) => new Map(current).set(key, kind)), []);
	const unmark = useCallback(
		(key: string) =>
			setTally((current) => {
				if (!current.has(key)) return current;
				const next = new Map(current);
				next.delete(key);
				return next;
			}),
		[],
	);

	const cards = useMemo<DeckCard[]>(() => {
		const list = order.filter((key) => byKey.has(key) && !tally.has(key)).map((key) => ({ key, wait: byKey.get(key)!, gone: false }));
		if (holding && !list.some((card) => card.key === holding) && !tally.has(holding)) {
			const wait = lastSeen.current.get(holding);
			if (wait) list.unshift({ key: holding, wait, gone: true });
		}
		return list;
	}, [order, byKey, tally, holding]);

	const counts = useMemo(() => {
		const total: Record<Tally, number> = { done: 0, later: 0, skipped: 0 };
		for (const kind of tally.values()) total[kind] += 1;
		for (const key of opened) {
			if (tally.has(key) || byKey.has(key)) continue;
			// Hij maakte de kaart zelf af: weggezet (Later op de kaart) of gedaan.
			const wait = find(key);
			if (wait?.type === "item" && isSetAside(wait.item, now)) total.later += 1;
			else total.done += 1;
		}
		return total;
	}, [tally, opened, byKey, find, now]);
	const handled = counts.done + counts.later + counts.skipped;
	const total = handled + cards.length;

	const open = useCallback(
		(wait: Wait) => {
			setOpened((current) => new Set(current).add(wait.key));
			nav.openItem(wait.key);
		},
		[nav],
	);

	/** Wat een veeg (of knop, of pijltje) met deze kaart gaat doen: laat de kaart wegvliegen of terugveren. Opent zelf al wat opent. */
	const decide = useCallback(
		(wait: Wait, side: "right" | "left"): "fly" | "back" => {
			if (side === "right") {
				const plan = rightPlan(wait);
				if (plan.kind === "open" || wait.type !== "item") {
					open(wait);
					return "back";
				}
				// Moeilijk terug te draaien: eerst de vraag, een veeg maakt hem nooit af.
				if (plan.confirm) {
					setConfirming({ key: wait.key, item: wait.item, option: plan.option, label: plan.label });
					return "back";
				}
			}
			// Bewaren en antwoorden gaan naar je pc; wat alleen wordt overgeslagen niet.
			const sends = side === "right" || leftPlan(wait).kind === "postpone";
			if (sends && !online) {
				showToast(NOT_REACHABLE, { tone: "error" });
				return "back";
			}
			return "fly";
		},
		[online, open],
	);

	/** De kaart is weg van het scherm: nu gaat het echt. Geeft false als er niets is verstuurd (dan komt de kaart terug). */
	const perform = useCallback(
		(wait: Wait, side: "right" | "left"): boolean => {
			const key = wait.key;
			const undone = () => unmark(key);
			if (side === "right") {
				const plan = rightPlan(wait);
				if (plan.kind !== "answer" || wait.type !== "item") return false;
				const sent = ask(wait.item, { kind: "option", option: plan.option }, { label: plan.label, message: shortLabel(plan.label), spoken: `Verstuurd: ${plan.label}, ${wait.item.title}`, onUndo: undone, onFail: undone });
				if (sent) mark(key, "done");
				return sent;
			}
			if (wait.type === "item") {
				const sent = postpone(wait.item, { onUndo: undone, onFail: undone });
				if (sent) mark(key, "later");
				return sent;
			}
			// Wat het systeem zelf vraagt kan niet bewaard worden: het wordt alleen in deze ronde overgeslagen.
			mark(key, "skipped");
			showToast("Overgeslagen", { spoken: `Overgeslagen: ${autoTitle(wait.auto) || "kaart"}`, action: { label: "Ongedaan maken", run: undone }, ms: UNDO_MS, hold: true });
			return true;
		},
		[ask, postpone, mark, unmark],
	);

	/** "Ja" op "Weet je het zeker?": nu pas gaat het antwoord in de wacht. */
	const confirmed = useCallback(
		(choice: Confirming): boolean => {
			const undone = () => unmark(choice.key);
			const sent = ask(choice.item, { kind: "option", option: choice.option }, { label: choice.label, message: shortLabel(choice.label), spoken: `Verstuurd: ${choice.label}, ${choice.item.title}`, onUndo: undone, onFail: undone });
			if (sent) mark(choice.key, "done");
			return sent;
		},
		[ask, mark, unmark],
	);

	const summary = useMemo(() => finishText(counts), [counts]);
	const loaded = voor.stand.isSuccess || Boolean(voor.data);

	return {
		cards,
		handled,
		total,
		summary,
		counts,
		loaded,
		now,
		open,
		decide,
		perform,
		confirmed,
		confirming,
		clearConfirming: () => setConfirming(undefined),
		hold: setHolding,
		holding,
		online,
	};
}
