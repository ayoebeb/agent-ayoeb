import { useTranslation } from "react-i18next";
import { useNow } from "../../hooks/useNow";
import { useStand } from "../../hooks/useStand";
import { labelForHost } from "../../lib/host-clients";
import { LOCAL_HOST } from "../../lib/hosts";
import type { OrchestratorWaiting } from "../../lib/orchestrator-waiting";
import { standQuestionId, standWaitingCount } from "../../lib/stand";
import { HomeWaitingLine } from "../HomeWaitingLine";
import { StandBoard } from "./StandBoard";

/**
 * Home's "Waiting on you": the Stand of every project of this computer and of
 * the linked ones. On a first run, with nothing to show, it stays out of the way.
 */
export function HomeStand({ headingClassName, showEmpty }: { headingClassName?: string; showEmpty: boolean }) {
	const { t } = useTranslation();
	const now = useNow(60_000).getTime();
	const stand = useStand({ kind: "all" });
	const items = stand.items.filter((item) => item.group === "you");
	const auto = stand.auto.filter((item) => item.group === "you");
	const total = stand.items.length + stand.auto.length;

	// A waiting orchestrator whose question has its card here, answered or not, is
	// not announced a second time. No other card stands in for its question.
	const carded = new Set(
		[...items.filter((item) => item.id === standQuestionId(item.sessionId)), ...auto.filter((item) => item.kind === "orchestrator_input")].map(
			(item) => `${item.hostId}:${item.sessionId}`,
		),
	);
	const covered = (wait: OrchestratorWaiting) => carded.has(`${wait.hostId}:${wait.sessionId}`);

	if (stand.isPending || (total === 0 && !showEmpty)) return <HomeWaitingLine covered={covered} />;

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
			<StandBoard
				auto={stand.auto}
				empty={stand.isError ? null : <p className="text-sm text-passive" data-testid="home-stand-empty">{t("stand.empty")}</p>}
				hostLabel={hostLabel}
				items={stand.items}
				now={now}
				showProject
			/>
		</section>
	);
}
