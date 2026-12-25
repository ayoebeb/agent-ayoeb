import { useMemo, useState } from "react";
import { buildStandBoard, standColumnCount, standPrimary, STAND_COLUMNS, type StandColumn } from "../../renderer/lib/stand-board";
import { standItemKey, standWaitingCount, stillWaits, type StandAutoItem, type StandEntry, type StandItem } from "../../renderer/lib/stand-model";
import { ErrorNotice } from "../components/ErrorNotice";
import { FilterChips, visibleChips } from "../components/FilterChips";
import { Header } from "../components/Header";
import { Icon, Spinner } from "../components/Icon";
import { describeError } from "../lib/api";
import { isOpenRun, runBadge, useStandBoard, type AutopilotRun } from "../lib/autopilot";
import { hasChat, isUsagePrompt, usagePromptTitle } from "../lib/limit-prompts";
import { useNow, useProjects, useStandAction } from "../lib/queries";
import { useSentNotice } from "../lib/sent-notice";
import { ago } from "../lib/time";
import { StandDetail } from "./StandDetail";
import { UsageLimitSheet } from "./UsageLimitSheet";

export const COLUMN_LABEL: Record<StandColumn, string> = {
	decide: "Decide",
	test: "Test",
	do: "Do yourself",
	others: "Waiting",
	later: "Later",
};

/** What a card's big button says: the one thing a tap leads to. */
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

/** The first line of an explanation, without Markdown marks, for the card's one line of context. */
export function firstLine(detail: string): string {
	const line = detail.split("\n").find((entry) => entry.trim()) ?? "";
	return line
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[*_`#>]/g, "")
		.replace(/^\s*[-+]\s+/, "")
		.trim();
}

/** Which option a card's big button sends: the recommended one, else the first. */
function primaryOptionIndex(item: StandItem): number {
	const recommended = item.options.findIndex((option) => option.recommended);
	return recommended >= 0 ? recommended : 0;
}

type Opened = { key: string; confirm?: number };

/** What waits on the person: one focus card with its answer, then the rest as quiet rows. */
export function StandScreen({ onOpenChat }: { onOpenChat: (sessionId: string, title: string) => void }) {
	const { stand, runs, data } = useStandBoard();
	const projects = useProjects();
	const { answer } = useStandAction();
	const now = useNow();
	const [filter, setFilter] = useState<StandColumn | null>(null);
	const [opened, setOpened] = useState<Opened>();
	const [infoOpen, setInfoOpen] = useState(false);
	const [sendError, setSendError] = useState<string>();
	const [limitItem, setLimitItem] = useState<StandAutoItem>();
	const [sentText, flashSent] = useSentNotice();
	const model = useMemo(() => buildStandBoard({ items: data?.items ?? [], auto: data?.auto ?? [], now }), [data, now]);

	const every = [...STAND_COLUMNS.flatMap((column) => model.columns[column]), ...model.info.map((item): StandEntry => ({ item, duplicates: [] }))];
	const openedItem = opened ? every.find((entry) => standItemKey(entry.item) === opened.key)?.item : undefined;

	const nowEntry = model.nowKey ? every.find((entry) => standItemKey(entry.item) === model.nowKey) : undefined;
	const nowAuto = !nowEntry ? model.derived.decide[0] : undefined;
	const visible = STAND_COLUMNS.filter((column) => filter === null || filter === column);
	const projectNames = new Map((projects.data ?? []).map((project) => [project.id, project.name]));
	const openRuns = (runs.data ?? []).filter(isOpenRun);
	const waiting = data ? standWaitingCount(data) : 0;
	const total = STAND_COLUMNS.reduce((sum, column) => sum + standColumnCount(model, column), 0);

	const open = (item: StandItem, confirm?: number) => {
		setSendError(undefined);
		setOpened({ key: standItemKey(item), confirm });
	};

	/** The big button: an option goes out at once, unless the item says it is hard to undo; everything else opens the card. */
	function primary(item: StandItem) {
		const kind = standPrimary(item).kind;
		if (kind !== "option") return open(item);
		const index = primaryOptionIndex(item);
		if (item.confirm) return open(item, index);
		setSendError(undefined);
		answer.mutateAsync({ item, answer: { kind: "option", option: index } }).then(() => flashSent(), (failure: unknown) => setSendError(describeError(failure)));
	}

	/** A usage limit is answered in its own sheet; any other derived wait is answered in its chat, when it has one. */
	function openAuto(auto: StandAutoItem) {
		if (isUsagePrompt(auto)) setLimitItem(auto);
		else if (hasChat(auto)) onOpenChat(auto.sessionId, auto.projectName || auto.title);
	}

	return (
		<>
			<Header sub={waiting > 0 ? `${waiting} ${waiting === 1 ? "thing waits" : "things wait"} for you` : undefined} title="Stand" />
			<div className="pwa-scroll">
				<p aria-live="polite" className="pwa-sent" role="status">{sentText}</p>
				{stand.isError ? <ErrorNotice error={stand.error} onRetry={() => void stand.refetch()} retrying={stand.isFetching} /> : null}
				{stand.isPending ? <StandSkeleton /> : null}
				{!stand.isPending && model.empty && openRuns.length === 0 ? (
					<div className="pwa-empty">
						<span aria-hidden="true" className="pwa-empty-ring"><Icon name="done" size={44} /></span>
						<h2>Nothing needs you</h2>
						<p>New things show up here as soon as there is one.</p>
					</div>
				) : null}

				{openRuns.map((run) => (
					<RunStrip key={run.id} name={projectNames.get(run.projectId) || run.projectId} onOpen={onOpenChat} run={run} />
				))}

				{nowEntry || nowAuto ? (
					<section aria-label="Do now" className="pwa-hero">
						{nowEntry ? (
							<>
								<button className="pwa-hero-open" onClick={() => open(nowEntry.item)} type="button">
									<span className="pwa-meta"><i aria-hidden="true" className="pwa-dot" data-tone="needs" />Do now · {nowEntry.item.projectName || nowEntry.item.projectId} · {ago(nowEntry.item.updatedAt, now)}</span>
									<span className="pwa-hero-title">{nowEntry.item.title}</span>
									{firstLine(nowEntry.item.detail) ? <span className="pwa-hero-context">{firstLine(nowEntry.item.detail)}</span> : null}
								</button>
								{primaryLabel(nowEntry.item) ? (
									<button className="pwa-button pwa-button-primary pwa-button-big pwa-hero-primary" disabled={answer.isPending} onClick={() => primary(nowEntry.item)} type="button">
										<span>{answer.isPending ? "Sending…" : primaryLabel(nowEntry.item)}</span>
										{!answer.isPending && standPrimary(nowEntry.item).kind === "option" && nowEntry.item.options[primaryOptionIndex(nowEntry.item)]?.recommended ? <span className="pwa-tag">Recommended</span> : null}
									</button>
								) : null}
								{standPrimary(nowEntry.item).kind === "option" && nowEntry.item.options.length > 1 ? (
									<button className="pwa-button pwa-button-quiet" onClick={() => open(nowEntry.item)} type="button">
										Other choices
									</button>
								) : null}
								{sendError ? <p className="pwa-error" role="alert">{sendError}</p> : null}
							</>
						) : null}
						{nowAuto ? (
							<>
								{autoAction(nowAuto) ? (
									<button className="pwa-hero-open" onClick={() => openAuto(nowAuto)} type="button">
										<AutoHeroText auto={nowAuto} now={now} />
									</button>
								) : (
									<div className="pwa-hero-open">
										<AutoHeroText auto={nowAuto} now={now} />
									</div>
								)}
								{autoAction(nowAuto) ? (
									<button className="pwa-button pwa-button-primary pwa-button-big pwa-hero-primary" onClick={() => openAuto(nowAuto)} type="button">
										{autoAction(nowAuto)}
									</button>
								) : null}
							</>
						) : null}
					</section>
				) : null}

				{total > 0 ? (
					<FilterChips
						all={{ label: "All", count: total }}
						chips={visibleChips(STAND_COLUMNS.map((column) => ({ id: column, label: COLUMN_LABEL[column], count: standColumnCount(model, column) })), filter)}
						label="Sections"
						onChange={setFilter}
						value={filter}
					/>
				) : null}

				<ul className="pwa-list">
					{visible.flatMap((column) => {
						// The Do now card above already shows its own item, so the list does not repeat it (unless a chip narrows the list).
						const shownAbove = (key: string | undefined) => filter === null && key !== undefined && key === model.nowKey;
						const entries = model.columns[column].filter(({ item }) => (stillWaits(item) || column === "others") && !shownAbove(standItemKey(item)));
						const autos = (column === "decide" ? model.derived.decide : column === "others" ? model.derived.others : []).filter((auto) => !(filter === null && auto === nowAuto));
						return [
							...entries.map(({ item }) => (
								<li key={standItemKey(item)}>
									<ItemRow item={item} label={COLUMN_LABEL[column]} now={now} onOpen={() => open(item)} />
								</li>
							)),
							...autos.map((auto) => (
								<li key={`${auto.kind}:${auto.sessionId}:${auto.key}`}>
									<AutoRow auto={auto} now={now} onOpen={openAuto} />
								</li>
							)),
						];
					})}
				</ul>
				{filter !== null && standColumnCount(model, filter) === 0 ? <p className="pwa-muted pwa-pad">Nothing in {COLUMN_LABEL[filter]}.</p> : null}

				{filter === null && model.info.length > 0 ? (
					<section aria-label="For info" className="pwa-info">
						<button aria-expanded={infoOpen} className="pwa-row-button" onClick={() => setInfoOpen(!infoOpen)} type="button">
							<span className="pwa-row-main">
								<span className="pwa-row-title">For info</span>
								<span className="pwa-row-sub">{model.info.length} {model.info.length === 1 ? "update" : "updates"}, nothing to do</span>
							</span>
							<span className="pwa-row-go" data-open={infoOpen}><Icon name="down" size={22} /></span>
						</button>
						{infoOpen ? (
							<ul className="pwa-list">
								{model.info.map((item) => (
									<li key={standItemKey(item)}>
										<ItemRow item={item} label="For info" now={now} onOpen={() => open(item)} />
									</li>
								))}
							</ul>
						) : null}
					</section>
				) : null}
			</div>
			{openedItem ? <StandDetail confirmOption={opened?.confirm} item={openedItem} onClose={() => setOpened(undefined)} onSent={() => flashSent()} /> : null}
			{limitItem ? <UsageLimitSheet item={limitItem} onClose={() => setLimitItem(undefined)} /> : null}
		</>
	);
}

/** The words of the Do now card for a wait AO derived itself: where, who, how long, what it is, and why (the first line of its explanation). */
function AutoHeroText({ auto, now }: { auto: StandAutoItem; now: number }) {
	const meta = ["Do now", auto.projectName, auto.who, ago(auto.since ?? undefined, now)].filter(Boolean).join(" · ");
	const context = firstLine(auto.detail);
	return (
		<>
			<span className="pwa-meta"><i aria-hidden="true" className="pwa-dot" data-tone="needs" />{meta}</span>
			<span className="pwa-hero-title">{autoTitle(auto)}</span>
			{context ? <span className="pwa-hero-context">{context}</span> : null}
		</>
	);
}

/** A run that is open, as one bar on top of the Stand: it opens that chat. */
function RunStrip({ run, name, onOpen }: { run: AutopilotRun; name: string; onOpen: (sessionId: string, title: string) => void }) {
	const parked = run.state === "parked";
	return (
		<button className="pwa-strip" data-state={run.state} onClick={() => onOpen(run.sessionId, name)} type="button">
			{parked ? <i aria-hidden="true" className="pwa-dot" data-tone="needs" /> : run.state === "running" ? <Spinner /> : <i aria-hidden="true" className="pwa-dot" />}
			<span className="pwa-row-main">
				<span className="pwa-row-title">{runBadge(run)}</span>
				<span className="pwa-row-sub">{name}</span>
			</span>
			<span className="pwa-row-go"><Icon name="go" size={22} /></span>
		</button>
	);
}

function ItemRow({ item, label, now, onOpen }: { item: StandItem; label: string; now: number; onOpen: () => void }) {
	return (
		<button className="pwa-row-button" onClick={onOpen} type="button">
			<span className="pwa-row-main">
				<span className="pwa-row-title pwa-row-title-wrap">{item.title}</span>
				<span className="pwa-row-sub">
					{label} · {item.projectName || item.projectId}
				</span>
			</span>
			<span className="pwa-row-time">{ago(item.updatedAt, now)}</span>
		</button>
	);
}

/** What an automatic item leads to, in words: its own question, its chat, or nothing (an item without a chat never says "Open chat"). */
export function autoAction(auto: StandAutoItem): string | undefined {
	if (isUsagePrompt(auto)) return "Switch account or wait";
	return hasChat(auto) ? "Open chat" : undefined;
}

/** The title of an automatic item: a usage limit says what is asked, like the desktop card. */
export function autoTitle(auto: StandAutoItem): string {
	return isUsagePrompt(auto) ? usagePromptTitle(auto.title) : auto.title;
}

/** The second line of an automatic row: only the parts that exist, so it never ends in a bare separator. */
export function autoSub(auto: StandAutoItem): string {
	return [auto.projectName, auto.who, autoAction(auto)].filter(Boolean).join(" · ");
}

/** A wait AO derived itself (a worker's question, an approval, a parked Autonomous, a usage limit). */
function AutoRow({ auto, now, onOpen }: { auto: StandAutoItem; now: number; onOpen: (auto: StandAutoItem) => void }) {
	const body = (
		<>
			<span className="pwa-row-main">
				<span className="pwa-row-title pwa-row-title-wrap">{autoTitle(auto)}</span>
				<span className="pwa-row-sub">{autoSub(auto)}</span>
			</span>
			<span className="pwa-row-time">{ago(auto.since ?? undefined, now)}</span>
		</>
	);
	return autoAction(auto) ? (
		<button className="pwa-row-button" onClick={() => onOpen(auto)} type="button">
			{body}
		</button>
	) : (
		<div className="pwa-row-button">{body}</div>
	);
}

/** The page keeps its final shape while the first answer is on its way. */
function StandSkeleton() {
	return (
		<div aria-busy="true" aria-label="Loading" className="pwa-skeleton" role="status">
			<span className="pwa-sk" style={{ height: 150 }} />
			<span className="pwa-sk" style={{ height: 18, width: "70%" }} />
			<span className="pwa-sk" style={{ height: 18, width: "55%" }} />
		</div>
	);
}
