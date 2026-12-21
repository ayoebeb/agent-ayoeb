import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { standItemKey, stillWaits, type StandAutoItem, type StandItem } from "../../lib/stand";
import { STAND_COLUMNS, STAND_COLUMN_DOT, type StandColumn } from "../../lib/stand-board";
import { cn } from "../../lib/utils";
import { DetailPanel, InfoBar, KanbanCard, useStandSelection } from "./StandKanban";

/**
 * The Stand in the narrow right rail: the same cards as the Board, one compact
 * list per column with its count and the "Do now" card on top. A card opens the
 * same detail panel, which takes the place of the list until it is closed.
 * `children` (the crew) sit below the list.
 */
export function StandRail({ items, auto, now, hostLabel, isError = false, isPending = false, crewEmpty = true, children }: {
	/** As useStand orders them: open first, newest first. */
	items: StandItem[];
	auto: StandAutoItem[];
	now: number;
	hostLabel: (hostId: string) => string | undefined;
	isError?: boolean;
	isPending?: boolean;
	/** The crew below has nothing to show either, so an empty Stand says so. */
	crewEmpty?: boolean;
	children?: ReactNode;
}) {
	const { t } = useTranslation();
	const { model, selected, setSelectedKey, onBusyChange } = useStandSelection({ items, auto, now });

	if (selected) {
		return (
			<DetailPanel
				column={selected.column}
				duplicates={selected.entry && selected.entry.item === selected.item ? selected.entry.duplicates : []}
				hostLabel={hostLabel(selected.item.hostId)}
				inline
				item={selected.item}
				key={standItemKey(selected.item)}
				now={now}
				onBusyChange={onBusyChange}
				onClose={() => setSelectedKey(undefined)}
				onSelect={(item) => setSelectedKey(standItemKey(item))}
			/>
		);
	}

	const open = (item: StandItem) => setSelectedKey(standItemKey(item));
	const card = (column: StandColumn, entry: (typeof model.columns)[StandColumn][number]) => (
		<KanbanCard
			column={column}
			copies={entry.duplicates.length + 1}
			hostLabel={hostLabel(entry.item.hostId)}
			isNow={standItemKey(entry.item) === model.nowKey}
			item={entry.item}
			key={standItemKey(entry.item)}
			now={now}
			onOpen={() => open(entry.item)}
			selected={false}
			showProject={false}
		/>
	);
	const nowColumn = STAND_COLUMNS.find((column) => model.columns[column].some((entry) => standItemKey(entry.item) === model.nowKey));
	const nowEntry = nowColumn ? model.columns[nowColumn].find((entry) => standItemKey(entry.item) === model.nowKey) : undefined;
	// What the cards of the board count; workers that wait on the person are the crew rows below.
	const countOf = (column: StandColumn) => model.columns[column].filter(({ item }) => stillWaits(item) || column === "others").length;
	const shown = STAND_COLUMNS.filter((column) => model.columns[column].length > 0);

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-testid="stand-rail">
			<div className="board-scrollbar min-h-0 flex-1 overflow-y-auto pb-3">
				<InfoBar infos={model.info} onOpen={open} />
				{isError ? <p className="px-3 py-1 text-caption text-destructive" role="alert">{t("stand.loadFailed")}</p> : null}
				{nowColumn && nowEntry ? (
					<ul className="px-2 pt-2" data-testid="stand-rail-now">
						{card(nowColumn, nowEntry)}
					</ul>
				) : null}
				{shown.map((column) => {
					const label = t(column === "others" ? "stand.column.others" : `stand.category.${column}`);
					const cards = model.columns[column].filter((entry) => standItemKey(entry.item) !== model.nowKey);
					return (
						<section aria-label={label} className="flex flex-col" data-testid={`stand-rail-column-${column}`} key={column}>
							<h3 className="flex items-center gap-2 px-3 pb-1 pt-3 text-caption font-medium text-muted-foreground">
								<span aria-hidden="true" className={cn("size-2 rounded-full", STAND_COLUMN_DOT[column])} />
								<span className="min-w-0 truncate">{label}</span>
								<span className="tabular-nums text-passive" data-testid="stand-rail-count">{countOf(column)}</span>
							</h3>
							{cards.length > 0 ? <ul className="flex flex-col gap-2 px-2">{cards.map((entry) => card(column, entry))}</ul> : null}
						</section>
					);
				})}
				{model.empty && crewEmpty ? <p className="px-3 py-2 text-sm text-passive">{isPending ? t("common.loading") : t("stand.empty")}</p> : null}
				{children}
			</div>
		</div>
	);
}
