import { buildStandBoard } from "../../renderer/lib/stand-board";
import { isStandItemStale, standAutoKey, standItemKey, stillWaits, type StandAutoItem, type StandData, type StandItem } from "../../renderer/lib/stand-model";

// Wat er op het eerste scherm komt, uit de Stand van je pc. De regels (wat telt als "wacht op jou", welke
// kaart eerst) zijn die van het bureaubladprogramma; hier worden ze alleen in vijf lijstjes gezet.

export type Wait = { type: "item"; key: string; item: StandItem } | { type: "auto"; key: string; auto: StandAutoItem };

export type VoorJou = {
	/** Wat op jou wacht, de eerste is de kaart bovenaan. */
	waits: Wait[];
	/** Wat je even hebt weggezet, of wat een datum heeft. */
	later: StandItem[];
	/** Berichten waar je niets mee hoeft. */
	info: StandItem[];
	/** Wat loopt of op iemand anders wacht. */
	others: Wait[];
};

/** De nieuwe dag begint om 05:00: wat 's avonds laat wordt weggezet komt 's ochtends terug, niet om middernacht. */
export const DAY_STARTS_AT_HOUR = 5;

/** Het eerstvolgende begin van een dag (05:00) na `at`, op deze telefoon. Zo lang de telefoon en de pc in dezelfde tijdzone staan, is het ook het begin van de dag op de pc. */
export const startOfNextDay = (at: number): number => {
	const day = new Date(at);
	const today = new Date(day.getFullYear(), day.getMonth(), day.getDate(), DAY_STARTS_AT_HOUR).getTime();
	return at < today ? today : new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, DAY_STARTS_AT_HOUR).getTime();
};

/**
 * Een kaart waarvan je zei dat hij nog nodig is ("Later", of naar links geveegd in Doorlopen), die daarna niet is veranderd
 * en waarvan de dag nog niet voorbij is (een dag loopt van 05:00 tot 05:00): die staat onder "Later". Daarna komt hij vanzelf terug onder wat wacht.
 * De tijd van het bewaren is de enige vastlegging: er komt niets bij.
 */
export const isSetAside = (item: StandItem, now: number): boolean =>
	Boolean(item.keptAt) && Date.parse(item.keptAt!) >= Date.parse(item.updatedAt) && now < startOfNextDay(Date.parse(item.keptAt!));

const itemWait = (item: StandItem): Wait => ({ type: "item", key: standItemKey(item), item });
const autoWait = (auto: StandAutoItem): Wait => ({ type: "auto", key: standAutoKey(auto), auto });

export function buildVoorJou({ data, now, hidden }: { data: StandData | undefined; now: number; hidden: ReadonlySet<string> }): VoorJou {
	if (!data) return { waits: [], later: [], info: [], others: [] };
	const model = buildStandBoard({ items: data.items, auto: data.auto, now });
	const open = (column: "decide" | "test" | "do" | "later") =>
		model.columns[column].map((entry) => entry.item).filter((item) => stillWaits(item) && !hidden.has(standItemKey(item)));
	// Vers voor oud: wat al dagen blijft liggen komt na wat net is binnengekomen.
	const fresh = (items: StandItem[]) => [...items.filter((item) => !isStandItemStale(item, now)), ...items.filter((item) => isStandItemStale(item, now))];
	const asideOf = (items: StandItem[]) => items.filter((item) => isSetAside(item, now));
	const activeOf = (items: StandItem[]) => items.filter((item) => !isSetAside(item, now));

	const decide = open("decide");
	const test = open("test");
	const doing = open("do");
	const waits: Wait[] = [
		...fresh(activeOf(decide)).map(itemWait),
		...model.derived.decide.map(autoWait),
		...fresh(activeOf(test)).map(itemWait),
		...fresh(activeOf(doing)).map(itemWait),
	];
	const due = (item: StandItem) => item.due ?? "9999-99-99";
	const later = [...open("later"), ...asideOf(decide), ...asideOf(test), ...asideOf(doing)].sort((a, b) => due(a).localeCompare(due(b)));
	const info = model.info.filter((item) => !hidden.has(standItemKey(item)) && stillWaits(item));
	const others: Wait[] = [
		...model.columns.others.map((entry) => entry.item).filter((item) => !hidden.has(standItemKey(item))).map(itemWait),
		...model.derived.others.map(autoWait),
	];
	return { waits, later, info, others };
}

/** Hoeveel dingen op jou wachten: dit is het getal op het tabblad. */
export const waitCount = (voorJou: VoorJou): number => voorJou.waits.length;
