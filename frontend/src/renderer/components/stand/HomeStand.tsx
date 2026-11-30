import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNow } from "../../hooks/useNow";
import { useStand } from "../../hooks/useStand";
import { labelForHost } from "../../lib/host-clients";
import { LOCAL_HOST } from "../../lib/hosts";
import type { OrchestratorWaiting } from "../../lib/orchestrator-waiting";
import { STAND_WAITING_ITEM_ID, standAutoKey, standItemKey, standWaitingCount, stillWaits } from "../../lib/stand";
import { HomeWaitingLine } from "../HomeWaitingLine";
import { Button } from "../ui/button";
import { StandItemCard } from "./StandItemCard";
import { StandAutoRow } from "./StandRows";

const SHOWN = 4;

/**
 * Home's "Waiting on you": every project of this computer and of the linked
 * ones. On a first run, with nothing to show, it stays out of the way.
 */
export function HomeStand({ headingClassName, showEmpty }: { headingClassName?: string; showEmpty: boolean }) {
	const { t } = useTranslation();
	const now = useNow(60_000).getTime();
	const stand = useStand({ kind: "all" });
	const [expanded, setExpanded] = useState(false);
	const items = stand.items.filter((item) => item.group === "you");
	const auto = stand.auto.filter((item) => item.group === "you");
	const total = items.length + auto.length;

	// A waiting orchestrator that has a card here is not announced a second time,
	// nor right after the user answered its question's card.
	const carded = new Set(
		[...items.filter((item) => stillWaits(item) || item.id === STAND_WAITING_ITEM_ID), ...auto.filter((item) => item.kind === "orchestrator_input")].map(
			(item) => `${item.hostId}:${item.sessionId}`,
		),
	);
	const covered = (wait: OrchestratorWaiting) => carded.has(`${wait.hostId}:${wait.sessionId}`);

	if (stand.isPending || (total === 0 && !showEmpty)) return <HomeWaitingLine covered={covered} />;

	const shownItems = expanded ? items : items.slice(0, SHOWN);
	const shownAuto = expanded ? auto : auto.slice(0, Math.max(0, SHOWN - shownItems.length));
	const hostLabel = (id: string) => (id === LOCAL_HOST ? undefined : (labelForHost(id) ?? id));
	const waiting = standWaitingCount(stand);

	return (
		<section aria-label={t("stand.groupYou")} className="space-y-2 pb-3" data-testid="home-stand">
			<h2 className={headingClassName}>
				{t("stand.groupYou")}
				{waiting > 0 ? <span className="ml-2 tabular-nums text-passive">{waiting}</span> : null}
			</h2>
			<HomeWaitingLine covered={covered} />
			{stand.isError ? <p className="text-sm text-destructive" role="alert">{t("stand.loadFailed")}</p> : null}
			{shownItems.length > 0 ? (
				<ul className="flex flex-col gap-2">
					{shownItems.map((item) => (
						<StandItemCard hostLabel={hostLabel(item.hostId)} item={item} key={standItemKey(item)} now={now} showProject />
					))}
				</ul>
			) : null}
			{shownAuto.length > 0 ? (
				<ul className="flex flex-col divide-y divide-border rounded-lg bg-interactive-hover">
					{shownAuto.map((item) => (
						<StandAutoRow hostLabel={hostLabel(item.hostId)} item={item} key={standAutoKey(item)} now={now} showProject />
					))}
				</ul>
			) : null}
			{total === 0 && !stand.isError ? <p className="text-sm text-passive" data-testid="home-stand-empty">{t("stand.empty")}</p> : null}
			{total > SHOWN ? (
				<Button aria-expanded={expanded} onClick={() => setExpanded((open) => !open)} size="xs" variant="quiet">
					{expanded ? t("stand.showFewer") : t("stand.showAll", { total })}
				</Button>
			) : null}
		</section>
	);
}
