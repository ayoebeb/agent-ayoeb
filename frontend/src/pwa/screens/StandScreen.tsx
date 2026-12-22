import { useMemo, useState } from "react";
import { buildStandBoard, standColumnCount, standPrimary, STAND_COLUMNS, type StandColumn } from "../../renderer/lib/stand-board";
import { standItemKey, stillWaits, type StandAutoItem, type StandEntry, type StandItem } from "../../renderer/lib/stand-model";
import { Header } from "../components/Header";
import { useBackToClose } from "../lib/back";
import { describeError } from "../lib/api";
import { useNow, useStand } from "../lib/queries";
import { ago } from "../lib/time";
import { StandDetail } from "./StandDetail";

export const COLUMN_LABEL: Record<StandColumn, string> = {
	decide: "Decide",
	test: "Test",
	do: "Do yourself",
	others: "Waiting",
	later: "Later",
};

/** What a card's pill says: the one thing a tap leads to. */
export function primaryLabel(item: StandItem): string {
	const primary = standPrimary(item);
	switch (primary.kind) {
		case "option":
			return primary.label;
		case "reply":
			return "Reply";
		case "copy":
			return "Copy command";
		case "link":
			return "Open link";
		case "dismiss":
			return "Dismiss";
		case "done":
			return "Done";
		default:
			return "";
	}
}

/** What waits on the person (and on others), as phone cards. */
export function StandScreen({ onOpenChat }: { onOpenChat: (sessionId: string, title: string) => void }) {
	const stand = useStand();
	const now = useNow();
	const [filter, setFilter] = useState<StandColumn | null>(null);
	const [openKey, setOpenKey] = useState<string>();
	const model = useMemo(() => buildStandBoard({ items: stand.data?.items ?? [], auto: stand.data?.auto ?? [], now }), [stand.data, now]);

	const every = [...STAND_COLUMNS.flatMap((column) => model.columns[column]), ...model.info.map((item): StandEntry => ({ item, duplicates: [] }))];
	const opened = openKey ? every.find((entry) => standItemKey(entry.item) === openKey)?.item : undefined;
	useBackToClose(Boolean(opened), () => setOpenKey(undefined));

	const nowEntry = model.nowKey ? every.find((entry) => standItemKey(entry.item) === model.nowKey) : undefined;
	const nowAuto = !nowEntry ? model.derived.decide[0] : undefined;
	const visible = STAND_COLUMNS.filter((column) => filter === null || filter === column);

	return (
		<>
			<Header title="Stand" />
			<div className="pwa-scroll">
				{stand.isError ? <p className="pwa-error" role="alert">{describeError(stand.error)}</p> : null}
				{stand.isPending ? <p className="pwa-muted pwa-pad">Loading…</p> : null}
				{!stand.isPending && model.empty ? <p className="pwa-empty">Nothing needs you right now.</p> : null}

				{nowEntry || nowAuto ? (
					<section aria-label="Do now" className="pwa-donow">
						<h2>Do now</h2>
						{nowEntry ? <ItemCard item={nowEntry.item} now={now} onOpen={() => setOpenKey(standItemKey(nowEntry.item))} /> : null}
						{nowAuto ? <AutoCard auto={nowAuto} now={now} onOpen={onOpenChat} /> : null}
					</section>
				) : null}

				<div aria-label="Sections" className="pwa-chips" role="group">
					{STAND_COLUMNS.map((column) => (
						<button aria-pressed={filter === column} className="pwa-chip" key={column} onClick={() => setFilter(filter === column ? null : column)} type="button">
							{COLUMN_LABEL[column]} <span className="pwa-chip-count">{standColumnCount(model, column)}</span>
						</button>
					))}
				</div>

				{visible.map((column) => {
					// The Do now card above already shows its own item, so the list does not repeat it (unless a chip narrows the list).
					const shownAbove = (key: string | undefined) => filter === null && key !== undefined && key === model.nowKey;
					const entries = model.columns[column].filter(({ item }) => (stillWaits(item) || column === "others") && !shownAbove(standItemKey(item)));
					const autos = (column === "decide" ? model.derived.decide : column === "others" ? model.derived.others : []).filter((auto) => !(filter === null && auto === nowAuto));
					if (entries.length === 0 && autos.length === 0) return filter === column ? <p className="pwa-empty" key={column}>Nothing in {COLUMN_LABEL[column]}.</p> : null;
					return (
						<section aria-label={COLUMN_LABEL[column]} className="pwa-section" key={column}>
							<h2>{COLUMN_LABEL[column]}</h2>
							{entries.map(({ item }) => (
								<ItemCard item={item} key={standItemKey(item)} now={now} onOpen={() => setOpenKey(standItemKey(item))} />
							))}
							{autos.map((auto) => (
								<AutoCard auto={auto} key={`${auto.kind}:${auto.sessionId}:${auto.key}`} now={now} onOpen={onOpenChat} />
							))}
						</section>
					);
				})}

				{filter === null && model.info.length > 0 ? (
					<section aria-label="For info" className="pwa-section">
						<h2>For info</h2>
						{model.info.map((item) => (
							<ItemCard item={item} key={standItemKey(item)} now={now} onOpen={() => setOpenKey(standItemKey(item))} />
						))}
					</section>
				) : null}
			</div>
			{opened ? <StandDetail item={opened} onClose={() => setOpenKey(undefined)} /> : null}
		</>
	);
}

function ItemCard({ item, now, onOpen }: { item: StandItem; now: number; onOpen: () => void }) {
	const pill = primaryLabel(item);
	return (
		<button className="pwa-card" onClick={onOpen} type="button">
			<span className="pwa-card-title">{item.title}</span>
			<span className="pwa-card-meta">
				{item.projectName || item.projectId} · {ago(item.updatedAt, now)}
			</span>
			{pill ? <span className="pwa-pill">{pill}</span> : null}
		</button>
	);
}

/** A wait AO derived itself (a worker's question, an approval): it is answered in that session's chat. */
function AutoCard({ auto, now, onOpen }: { auto: StandAutoItem; now: number; onOpen: (sessionId: string, title: string) => void }) {
	return (
		<button className="pwa-card" onClick={() => onOpen(auto.sessionId, auto.projectName || auto.title)} type="button">
			<span className="pwa-card-title">{auto.title}</span>
			<span className="pwa-card-meta">
				{auto.projectName} · {auto.who} · {ago(auto.since ?? undefined, now)}
			</span>
			<span className="pwa-pill">Open chat</span>
		</button>
	);
}
