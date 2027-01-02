import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check } from "@/components/app-icons";
import { useNow } from "../../hooks/useNow";
import { useStand } from "../../hooks/useStand";
import { compactAge } from "../../lib/crew";
import { labelForHost } from "../../lib/host-clients";
import { LOCAL_HOST } from "../../lib/hosts";
import { clearStandCardRequest, usePendingStandCard } from "../../lib/stand-open";
import {
	dismissStandItem,
	isStandItemStale,
	refreshStand,
	standItemKey,
	standQuietDays,
	stillWaits,
	type StandAutoItem,
	type StandEntry,
	type StandItem,
} from "../../lib/stand";
import {
	buildStandBoard,
	standColumnCount,
	standDoneThisWeek,
	standPrimary,
	standProjectDot,
	standProjectKey,
	standProjects,
	STAND_COLUMNS,
	STAND_COLUMN_DOT,
	type StandColumn,
} from "../../lib/stand-board";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import { Pressable } from "../ui/pressable";
import { StandAutoRow } from "./StandRows";
import { StandItemCard } from "./StandItemCard";

/**
 * The Stand as a task board: what waits on the user in columns (decide, test,
 * do yourself, later) and what waits on others, a bar for what is only for
 * information, and a detail panel with every action of the card that is opened.
 * It reads every project of this and the linked computers, with chips to narrow
 * it to one.
 */
export function StandTab({ defaultProjectKey }: { /** The project of the board this tab is on; the chips can widen it. */ defaultProjectKey?: string }) {
	const { t } = useTranslation();
	const now = useNow(60_000).getTime();
	const stand = useStand({ kind: "all" });
	return (
		<StandKanban
			auto={stand.auto}
			defaultProjectKey={defaultProjectKey}
			hostLabel={(id) => (id === LOCAL_HOST ? undefined : (labelForHost(id) ?? id))}
			isError={stand.isError}
			isPending={stand.isPending}
			items={stand.items}
			loadingLabel={t("common.loading")}
			now={now}
		/>
	);
}

/**
 * What the board and the rail share: the Stand laid out in columns, the card
 * that is opened (Esc closes it, except while typing in it) and the cards held
 * in their column while a reply or a confirmation is open on them.
 */
export function useStandSelection({ items, auto, now, projectKey }: { items: StandItem[]; auto: StandAutoItem[]; now: number; projectKey?: string }) {
	// A card with a reply or a confirmation open stays in the column it was in,
	// whatever a refresh brings.
	const [held, setHeld] = useState<ReadonlyMap<string, StandColumn>>(new Map());
	const model = useMemo(() => buildStandBoard({ items, auto, now, projectKey, held }), [items, auto, now, projectKey, held]);
	const [selectedKey, setSelectedKey] = useState<string>();
	const every: { item: StandItem; column: StandColumn | "info"; entry?: StandEntry }[] = [
		...STAND_COLUMNS.flatMap((column) => model.columns[column].flatMap((entry) => [entry.item, ...entry.duplicates].map((item) => ({ item, column, entry })))),
		...model.info.map((item) => ({ item, column: "info" as const })),
	];
	const selected = selectedKey ? every.find(({ item }) => standItemKey(item) === selectedKey) : undefined;

	// A line of the morning card asked for a card of this board: select it once it is here.
	const wanted = usePendingStandCard();
	useEffect(() => {
		if (!wanted) return;
		const hit = every.find(({ item }) => item.hostId === wanted.hostId && item.projectId === wanted.projectId && item.id === wanted.id);
		if (!hit) return;
		setSelectedKey(standItemKey(hit.item));
		clearStandCardRequest(wanted);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- `every` is rebuilt from `model` on each render
	}, [wanted, model]);

	useEffect(() => {
		if (!selected) return;
		const onKey = (event: KeyboardEvent) => {
			// Esc inside the reply box (or any field) is not for the panel: it must not drop what the user is writing.
			const target = event.target instanceof HTMLElement ? event.target : undefined;
			if (target?.closest("textarea, input, select, [contenteditable=\"true\"]")) return;
			if (event.key === "Escape" && !event.defaultPrevented) setSelectedKey(undefined);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [selected]);

	const onBusyChange = (busy: boolean) => {
		if (!selected) return;
		setHeld((current) => {
			const key = standItemKey(selected.item);
			if (busy === current.has(key)) return current;
			const next = new Map(current);
			if (busy && selected.column !== "info") next.set(key, selected.column);
			else next.delete(key);
			return next;
		});
	};
	return { model, selected, setSelectedKey, onBusyChange };
}

export function StandKanban({ items, auto, now, defaultProjectKey, hostLabel, isError = false, isPending = false, loadingLabel }: {
	/** As useStand orders them: open first, newest first. */
	items: StandItem[];
	auto: StandAutoItem[];
	now: number;
	defaultProjectKey?: string;
	hostLabel: (hostId: string) => string | undefined;
	isError?: boolean;
	isPending?: boolean;
	loadingLabel?: string;
}) {
	const { t } = useTranslation();
	const projects = useMemo(() => standProjects(items, auto), [items, auto]);
	const [chosen, setChosen] = useState<string | undefined | null>(null);
	// Until the user picks a chip, the board's own project; a project with nothing on the Stand falls back to all.
	const projectKey = chosen === null ? (projects.some((project) => project.key === defaultProjectKey) ? defaultProjectKey : undefined) : chosen;
	const { model, selected, setSelectedKey, onBusyChange } = useStandSelection({ items, auto, now, projectKey });
	const doneThisWeek = useMemo(() => standDoneThisWeek(items, now), [items, now]);

	return (
		<section aria-label={t("stand.board.aria")} className="flex h-full min-h-0 flex-col" data-testid="stand-kanban">
			<InfoBar infos={model.info} onOpen={(item) => setSelectedKey(standItemKey(item))} />
			{projects.length > 1 ? (
				<div aria-label={t("stand.board.projectsLabel")} className="flex shrink-0 flex-wrap items-center gap-1.5 px-3 py-2" role="group">
					<Button aria-pressed={!projectKey} onClick={() => setChosen(undefined)} shape="pill" size="xs" variant="quiet">
						{t("stand.board.allProjects")}
					</Button>
					{projects.map((project) => (
						<Button aria-pressed={projectKey === project.key} key={project.key} onClick={() => setChosen(project.key)} shape="pill" size="xs" variant="quiet">
							<span aria-hidden="true" className={cn("size-2 rounded-full", standProjectDot(project.key))} />
							{project.name}
						</Button>
					))}
				</div>
			) : null}
			{isError ? <p className="px-3 py-1 text-caption text-destructive" role="alert">{t("stand.loadFailed")}</p> : null}
			<div className="flex min-h-0 flex-1">
				<div className="board-scrollbar min-w-0 flex-1 overflow-auto">
					{model.empty ? (
						<p className="px-4 py-6 text-sm text-passive" data-testid="stand-empty">{isPending ? (loadingLabel ?? t("common.loading")) : t("stand.empty")}</p>
					) : null}
					<div className="grid min-h-full grid-cols-[repeat(5,minmax(13rem,1fr))] divide-x divide-border">
						{STAND_COLUMNS.map((column) => (
							<Column
								auto={column === "decide" ? model.derived.decide : column === "others" ? model.derived.others : []}
								cards={model.columns[column]}
								column={column}
								count={standColumnCount(model, column)}
								hostLabel={hostLabel}
								key={column}
								nowKey={model.nowKey}
								now={now}
								onOpen={(item) => setSelectedKey(standItemKey(item))}
								selectedKey={selected ? standItemKey(selected.item) : undefined}
								showProject={!projectKey}
							/>
						))}
					</div>
				</div>
				{selected ? (
					<DetailPanel
						column={selected.column}
						duplicates={selected.entry && selected.entry.item === selected.item ? selected.entry.duplicates : []}
						hostLabel={hostLabel(selected.item.hostId)}
						item={selected.item}
						key={standItemKey(selected.item)}
						now={now}
						onBusyChange={onBusyChange}
						onClose={() => setSelectedKey(undefined)}
						onSelect={(item) => setSelectedKey(standItemKey(item))}
					/>
				) : null}
			</div>
			<footer className="flex h-9 shrink-0 items-center border-t border-border px-3 text-caption text-passive tabular-nums" data-testid="stand-done-week">
				{t("stand.board.doneWeek", { count: doneThisWeek })}
			</footer>
		</section>
	);
}

/** What is only for information: one thin bar, each item dismissible. */
export function InfoBar({ infos, onOpen }: { infos: StandItem[]; onOpen: (item: StandItem) => void }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [failed, setFailed] = useState<string>();
	if (infos.length === 0) return null;
	const remove = async (item: StandItem) => {
		setFailed(undefined);
		try {
			await dismissStandItem(item);
		} catch (cause) {
			setFailed(cause instanceof Error ? cause.message : String(cause));
		} finally {
			await refreshStand(queryClient);
		}
	};
	return (
		<div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-interactive-hover px-3 py-1.5 text-caption" data-testid="stand-info-bar">
			<span className="font-medium text-muted-foreground">{t("stand.board.info")}</span>
			{infos.map((item) => (
				<span className="flex min-w-0 max-w-full items-center gap-0.5" data-testid="stand-info" key={standItemKey(item)}>
					<Pressable className="min-w-0 truncate text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring" onClick={() => onOpen(item)} title={item.title}>
						{item.title}
					</Pressable>
					<CloseButton aria-label={t("stand.board.removeInfo", { title: item.title })} onClick={() => void remove(item)} size="icon-xs" />
				</span>
			))}
			{failed ? <span className="text-destructive" role="alert">{t("stand.failed", { error: failed })}</span> : null}
		</div>
	);
}

function Column({ column, cards, auto, count, now, nowKey, selectedKey, showProject, hostLabel, onOpen }: {
	column: StandColumn;
	cards: StandEntry[];
	auto: StandAutoItem[];
	count: number;
	now: number;
	nowKey: string | undefined;
	selectedKey: string | undefined;
	showProject: boolean;
	hostLabel: (hostId: string) => string | undefined;
	onOpen: (item: StandItem) => void;
}) {
	const { t } = useTranslation();
	const label = t(column === "others" ? "stand.column.others" : `stand.category.${column}`);
	return (
		<section aria-label={label} className="flex min-w-0 flex-col" data-testid={`stand-column-${column}`}>
			<h3 className="flex shrink-0 items-center gap-2 px-3 py-2 text-caption font-medium text-muted-foreground">
				<span aria-hidden="true" className={cn("size-2 rounded-full", STAND_COLUMN_DOT[column])} />
				<span className="min-w-0 truncate">{label}</span>
				<span className="tabular-nums text-passive" data-testid="stand-column-count">{count}</span>
			</h3>
			<ul className="flex flex-col gap-2 px-2 pb-3">
				{cards.map((entry) => (
					<KanbanCard
						column={column}
						copies={entry.duplicates.length + 1}
						hostLabel={hostLabel(entry.item.hostId)}
						isNow={standItemKey(entry.item) === nowKey}
						item={entry.item}
						key={standItemKey(entry.item)}
						now={now}
						onOpen={() => onOpen(entry.item)}
						selected={standItemKey(entry.item) === selectedKey}
						showProject={showProject}
					/>
				))}
			</ul>
			{auto.length > 0 ? (
				<ul className="mx-2 mb-3 flex flex-col divide-y divide-border rounded-lg bg-interactive-hover">
					{auto.map((item) => (
						<StandAutoRow hostLabel={hostLabel(item.hostId)} item={item} key={`${item.hostId}:${item.kind}:${item.projectId}:${item.key}`} now={now} showProject={showProject} />
					))}
				</ul>
			) : null}
		</section>
	);
}

/** One card of a column: the title, who and how old, and the one thing to do as a pill. */
export function KanbanCard({ item, column, copies, isNow, now, onOpen, selected, showProject, hostLabel }: {
	item: StandItem;
	column: StandColumn;
	copies: number;
	isNow: boolean;
	now: number;
	onOpen: () => void;
	selected: boolean;
	showProject: boolean;
	hostLabel: string | undefined;
}) {
	const { t } = useTranslation();
	const age = compactAge(now - Date.parse(item.updatedAt));
	const answered = Boolean(item.answeredAt) && !item.unconfirmed;
	const stale = isStandItemStale(item, now);
	const primary = standPrimary(item);
	const pill =
		primary.kind === "option" ? primary.label
		: primary.kind === "reply" ? t("stand.reply")
		: primary.kind === "copy" ? t("stand.copyCommand")
		: primary.kind === "link" ? t("stand.openLink")
		: primary.kind === "dismiss" ? t("stand.dismiss")
		: primary.kind === "done" ? t("stand.done")
		: undefined;
	const meta = [
		hostLabel,
		item.who || undefined,
		t(`crew.age.${age.unit}`, { count: age.count }),
		copies > 1 ? t("stand.copies", { count: copies }) : undefined,
	].filter(Boolean).join(" · ");
	return (
		<li data-column={column} data-item-id={item.id} data-stale={stale || undefined} data-testid="stand-card">
			<Pressable
				aria-pressed={selected}
				className={cn(
					"flex w-full min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-interactive-hover px-3 py-2.5 hover:bg-interactive-active focus-visible:outline-2 focus-visible:outline-ring",
					selected && "border-accent bg-interactive-active",
					(stale || answered) && "opacity-60",
				)}
				onClick={onOpen}
			>
				{isNow ? (
					<span className="w-fit rounded-full bg-status-in-review/20 px-2 py-0.5 text-caption font-medium text-status-in-review" data-testid="stand-card-now">{t("stand.board.doNow")}</span>
				) : null}
				<span className="line-clamp-3 break-words text-control font-medium text-foreground" title={item.title}>{item.title}</span>
				<span className="flex min-w-0 items-center gap-2 text-caption text-passive">
					{showProject && item.projectName ? (
						<span className="flex min-w-0 max-w-[50%] items-center gap-1" data-testid="stand-card-project">
							<span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", standProjectDot(standProjectKey(item)))} />
							<span className="truncate">{item.projectName}</span>
						</span>
					) : null}
					<span className="min-w-0 truncate tabular-nums">{meta}</span>
				</span>
				{stale ? <span className="text-caption text-muted-foreground" data-testid="stand-card-stale">{t("stand.board.quiet", { count: standQuietDays(item, now) })}</span> : null}
				{answered ? (
					<span className="flex min-w-0 items-start gap-1 text-caption text-muted-foreground" data-testid="stand-card-answered">
						<Check aria-hidden="true" className="mt-0.5 size-icon-sm shrink-0 text-success" />
						<span className="line-clamp-2 min-w-0 break-words">{t("stand.answered", { answer: item.answer })}</span>
					</span>
				) : pill && !stale ? (
					<span className={cn("w-fit max-w-full truncate rounded-full px-2 py-0.5 text-caption font-medium", pillTone(column))} data-testid="stand-card-pill">{pill}</span>
				) : null}
			</Pressable>
		</li>
	);
}

const pillTone = (column: StandColumn) =>
	({
		decide: "bg-status-working/20 text-status-working",
		test: "bg-status-validating/20 text-status-validating",
		do: "bg-status-in-review/20 text-status-in-review",
		others: "bg-status-merged/20 text-status-merged",
		later: "bg-interactive-active text-muted-foreground",
	})[column];

/** The right-hand panel of the opened card: where it is, what to do (every action), and the explanation. */
export function DetailPanel({ item, column, duplicates, hostLabel, now, onClose, onBusyChange, onSelect, inline = false }: {
	/** In the narrow rail the panel takes the place of the list: full width, no divider. */
	inline?: boolean;
	item: StandItem;
	column: StandColumn | "info";
	duplicates: StandItem[];
	hostLabel: string | undefined;
	now: number;
	onClose: () => void;
	onBusyChange: (busy: boolean) => void;
	onSelect: (item: StandItem) => void;
}) {
	const { t } = useTranslation();
	const age = compactAge(now - Date.parse(item.updatedAt));
	const label = column === "info" ? t("stand.category.info") : t(column === "others" ? "stand.column.others" : `stand.category.${column}`);
	const open = duplicates.filter((other) => stillWaits(other));
	return (
		<aside aria-label={t("stand.board.panelAria", { title: item.title })} className={cn(
				"board-scrollbar flex flex-col gap-3 overflow-y-auto bg-background px-4 py-3",
				inline ? "min-h-0 flex-1" : "w-[400px] max-w-[45%] shrink-0 border-l border-border",
			)}
			data-testid="stand-detail"
		>
			<header className="flex min-w-0 items-start gap-2">
				<div className="min-w-0 flex-1">
					<p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-passive">
						{column !== "info" ? <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", STAND_COLUMN_DOT[column])} /> : null}
						<span className="font-medium text-muted-foreground">{label}</span>
						{item.projectName ? <span className="flex min-w-0 items-center gap-1"><span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", standProjectDot(standProjectKey(item)))} /><span className="truncate">{item.projectName}</span></span> : null}
						{hostLabel ? <span className="truncate">{hostLabel}</span> : null}
						<span className="tabular-nums">{t(`crew.age.${age.unit}`, { count: age.count })}</span>
					</p>
					<h2 className="mt-1 break-words text-base font-semibold text-foreground" data-testid="stand-detail-title">{item.title}</h2>
				</div>
				<CloseButton aria-label={t("stand.board.closePanel")} onClick={onClose} size="icon-sm" />
			</header>
			<StandItemCard item={item} layout="panel" now={now} onBusyChange={onBusyChange} showProject={false} />
			{open.length > 0 ? (
				<div className="flex flex-col gap-1" data-testid="stand-detail-copies">
					<p className="text-caption text-muted-foreground">{t("stand.board.moreLikeThis", { count: open.length })}</p>
					{open.map((other) => (
						<Button className="h-auto justify-start whitespace-normal text-left" key={standItemKey(other)} onClick={() => onSelect(other)} size="xs" variant="quiet">
							{other.projectName ? `${other.projectName} · ` : ""}{other.title}
						</Button>
					))}
				</div>
			) : null}
		</aside>
	);
}
