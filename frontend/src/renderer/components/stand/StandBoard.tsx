import type { ReactElement, ReactNode } from "react";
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
	type StandEntry,
	type StandItem,
} from "../../lib/stand";
import { StandItemCard } from "./StandItemCard";
import { StandAutoRow, StandOthersRow } from "./StandRows";
import { StandSection } from "./StandSection";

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
	const entries = dedupeStandItems(items);
	const you = entries.filter(({ item }) => item.group === "you");
	const others = entries.filter(({ item }) => item.group === "others");
	const autoRow = (item: StandAutoItem) => (
		<StandAutoRow hostLabel={hostLabel(item.hostId)} item={item} key={standAutoKey(item)} now={now} showProject={showProject} />
	);
	const card = ({ item, duplicates }: StandEntry, highlighted = false) => (
		<StandItemCard
			// They can be of other projects, so each names its own.
			duplicates={duplicates.map((other) => (
				<StandItemCard hostLabel={hostLabel(other.hostId)} item={other} key={standItemKey(other)} now={now} showProject />
			))}
			highlighted={highlighted}
			hostLabel={hostLabel(item.hostId)}
			item={item}
			key={standItemKey(item)}
			now={now}
			showProject={showProject}
		/>
	);

	const derived = [...auto.filter((item) => item.group === "you").map(autoRow), ...decisionRows];
	const picked = pickStandNow(you, now, derived.length > 0);
	const derivedNow = picked === "derived" ? derived[0] : undefined;
	const derivedRest = derivedNow ? derived.slice(1) : derived;
	const autoOthers = auto.filter((item) => item.group === "others");
	const running = others.length + autoOthers.length + runningRows.length;

	const section = (category: StandCategory) => {
		const listed = you.filter((entry) => entry !== picked && standCategory(entry.item) === category);
		const rows = category === "decide" ? derivedRest : [];
		if (listed.length + rows.length === 0) return null;
		const waiting = listed.filter(({ item }) => stillWaits(item));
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
				{listed.length > 0 ? <ul className="flex flex-col gap-1.5">{listed.map((entry) => card(entry))}</ul> : null}
				{rows.length > 0 ? <ul className={rowList}>{rows}</ul> : null}
			</StandSection>
		);
	};

	return (
		<div className="flex flex-col gap-1">
			<div className="flex flex-col gap-1" data-testid="stand-group-you">
				{picked ? (
					<section aria-label={t("stand.nowDo")} className="pb-1" data-testid="stand-now">
						<h3 className="pb-1.5 text-caption font-medium text-muted-foreground">{t("stand.nowDo")}</h3>
						<ul className={derivedNow ? `${rowList} border border-accent` : "flex flex-col"}>
							{picked === "derived" ? derivedNow : card(picked, true)}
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
