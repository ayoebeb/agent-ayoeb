import { useState, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
	dedupeStandItems,
	isStandAwaitingDue,
	pickStandNow,
	standAutoKey,
	standCategory,
	standDueDate,
	standItemKey,
	stillWaits,
	STAND_CATEGORIES,
	type StandAutoItem,
	type StandCategory,
	type StandItem,
} from "../../lib/stand";
import { StandItemCard } from "./StandItemCard";
import { StandAutoRow, StandOthersRow } from "./StandRows";
import { StandSection } from "./StandSection";

/** Where a card is listed: under "Do now", or in a section. */
type Place = "now" | StandCategory;
/** One card as listed. `nested` is one of the items grouped under the card above it. */
type Card = { item: StandItem; copies: number; nested: boolean };

const CLOSED_AT_FIRST: ReadonlySet<StandCategory> = new Set(["later", "info"]);
const rowList = "flex flex-col divide-y divide-border rounded-lg bg-interactive-hover";

/**
 * The Stand itself, the same beside the orchestrator's chat and on Home: the one
 * thing to do now, then what waits on the user by category, then what runs
 * elsewhere. An empty section is not shown.
 */
export function StandBoard({ items, auto, now, showProject, hostLabel, empty, decisionRows = [], runningRows = [], runningFooter }: {
	/** As useStand orders them: open first, newest first. */
	items: StandItem[];
	auto: StandAutoItem[];
	now: number;
	showProject: boolean;
	hostLabel: (hostId: string) => string | undefined;
	/** Said when nothing waits on the user. */
	empty: ReactNode;
	/** The caller's own rows (`<li>`) of things to decide, such as a worker's question. */
	decisionRows?: ReactElement[];
	/** The caller's own rows (`<li>`) of things running elsewhere. */
	runningRows?: ReactElement[];
	/** Shown last under "running elsewhere". */
	runningFooter?: ReactNode;
}) {
	const { t, i18n } = useTranslation();
	const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
	// A card with a reply or a confirmation open stays where the user started it,
	// whatever a refresh brings: moving it to another list would remount it and
	// drop what they are doing.
	const [held, setHeld] = useState<ReadonlyMap<string, Place>>(new Map());
	const heldPlace = (item: StandItem) => held.get(standItemKey(item));

	const entries = dedupeStandItems(items);
	const you = entries.filter(({ item }) => item.group === "you");
	const others = entries.filter(({ item }) => item.group === "others");
	const autoRow = (item: StandAutoItem) => (
		<StandAutoRow hostLabel={hostLabel(item.hostId)} item={item} key={standAutoKey(item)} now={now} showProject={showProject} />
	);

	const derived = [...auto.filter((item) => item.group === "you").map(autoRow), ...decisionRows];
	const heldNow = you.find(({ item, duplicates }) => [item, ...duplicates].some((each) => heldPlace(each) === "now"));
	const picked = heldNow ?? pickStandNow(you.filter(({ item }) => !heldPlace(item)), now, derived.length > 0);
	const derivedNow = picked === "derived" ? derived[0] : undefined;
	const derivedRest = derivedNow ? derived.slice(1) : derived;
	const autoOthers = auto.filter((item) => item.group === "others");
	const running = others.length + autoOthers.length + runningRows.length;

	// Grouped items are listed as siblings of their card, not inside it, so
	// grouping them differently does not remount them either.
	const places = new Map<Place, Card[]>();
	const list = (place: Place, card: Card) => places.set(place, [...(places.get(place) ?? []), card]);
	for (const entry of you) {
		const place = heldPlace(entry.item) ?? (entry === picked ? "now" : standCategory(entry.item));
		list(place, { item: entry.item, copies: entry.duplicates.length + 1, nested: false });
		for (const other of entry.duplicates) {
			const otherPlace = heldPlace(other) ?? place;
			const nested = otherPlace === place;
			if (nested && !opened.has(standItemKey(entry.item)) && !held.has(standItemKey(other))) continue;
			list(otherPlace, { item: other, copies: 1, nested });
		}
	}

	const card = (place: Place, { item, copies, nested }: Card) => {
		const key = standItemKey(item);
		return (
			<StandItemCard
				copies={copies}
				highlighted={place === "now" && !nested}
				hostLabel={hostLabel(item.hostId)}
				item={item}
				key={key}
				nested={nested}
				now={now}
				onBusyChange={(busy) =>
					setHeld((current) => {
						const next = new Map(current);
						if (busy) next.set(key, place);
						else next.delete(key);
						return next;
					})
				}
				onOpenedChange={(open) =>
					setOpened((current) => {
						const next = new Set(current);
						if (open) next.add(key);
						else next.delete(key);
						return next;
					})
				}
				opened={opened.has(key)}
				// Grouped items can be of other projects, so each names its own.
				showProject={showProject || nested}
			/>
		);
	};

	const nowCards = places.get("now") ?? [];
	const section = (category: StandCategory) => {
		const cards = places.get(category) ?? [];
		const rows = category === "decide" ? derivedRest : [];
		if (cards.length + rows.length === 0) return null;
		const waiting = cards.filter(({ item, nested }) => !nested && stillWaits(item));
		const awaiting = waiting.filter(({ item }) => isStandAwaitingDue(item, now));
		const next = awaiting
			.map(({ item }) => standDueDate(item))
			.filter((date): date is Date => date !== undefined)
			.sort((a, b) => a.getTime() - b.getTime())[0];
		return (
			<StandSection
				count={waiting.length - awaiting.length + rows.length}
				defaultOpen={!CLOSED_AT_FIRST.has(category)}
				hint={next ? t("stand.next", { date: new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium" }).format(next) }) : undefined}
				id={category}
				key={category}
				label={t(`stand.category.${category}`)}
			>
				{cards.length > 0 ? <ul className="flex flex-col gap-1.5">{cards.map((each) => card(category, each))}</ul> : null}
				{rows.length > 0 ? <ul className={rowList}>{rows}</ul> : null}
			</StandSection>
		);
	};

	return (
		<div className="flex flex-col gap-1">
			<div className="flex flex-col gap-1" data-testid="stand-group-you">
				{derivedNow || nowCards.length > 0 ? (
					<section aria-label={t("stand.nowDo")} className="pb-1" data-testid="stand-now">
						<h3 className="pb-1.5 text-caption font-medium text-muted-foreground">{t("stand.nowDo")}</h3>
						<ul className={derivedNow ? `${rowList} border border-accent` : "flex flex-col gap-1.5"}>
							{derivedNow}
							{nowCards.map((each) => card("now", each))}
						</ul>
					</section>
				) : null}
				{STAND_CATEGORIES.map(section)}
				{you.length + derived.length === 0 ? <div data-testid="stand-empty-you">{empty}</div> : null}
			</div>
			{running > 0 || runningFooter ? (
				<div className="mt-2 border-t border-border pt-1" data-testid="stand-group-others">
					<StandSection count={running} defaultOpen={false} id="others" label={t("stand.othersSection")}>
						{running > 0 ? (
							<ul className={rowList}>
								{others.map(({ item }) => (
									<StandOthersRow hostLabel={hostLabel(item.hostId)} item={item} key={standItemKey(item)} now={now} showProject={showProject} />
								))}
								{autoOthers.map(autoRow)}
								{runningRows}
							</ul>
						) : null}
						{runningFooter}
					</StandSection>
				</div>
			) : null}
		</div>
	);
}
