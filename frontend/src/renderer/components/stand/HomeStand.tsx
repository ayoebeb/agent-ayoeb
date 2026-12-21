import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useStand } from "../../hooks/useStand";
import { writeBoardView } from "../../lib/board-view";
import { LOCAL_HOST, refKey } from "../../lib/hosts";
import { projectNavigateTarget } from "../../lib/navigate-to-session";
import type { OrchestratorWaiting } from "../../lib/orchestrator-waiting";
import { standCategory, standQuestionId, standWaitingCount, stillWaits } from "../../lib/stand";
import { HomeWaitingLine } from "../HomeWaitingLine";
import { Button } from "../ui/button";

/**
 * Home's "Waiting on you": a short summary of the Stand of every project of
 * this computer and of the linked ones, with a way to the Stand on the Board,
 * which is the one place that lists it. On a first run, with nothing to show,
 * it stays out of the way.
 */
export function HomeStand({ headingClassName, showEmpty }: { headingClassName?: string; showEmpty: boolean }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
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

	const waiting = standWaitingCount(stand);
	// What else waits on the user (to test, to do, to read, for later): counted, not listed.
	const more = items.filter((item) => stillWaits(item) && standCategory(item) !== "decide").length;
	// The Stand opens on the project of what waits first.
	const target = items.find(stillWaits) ?? auto[0] ?? stand.items[0] ?? stand.auto[0];
	const openStand = () => {
		if (!target) return;
		const hostId = target.hostId;
		writeBoardView(refKey({ host: hostId, id: target.projectId }), "stand");
		void navigate(projectNavigateTarget(target.projectId, hostId === LOCAL_HOST ? undefined : hostId));
	};

	return (
		<section aria-label={t("stand.groupYou")} className="space-y-2 pb-3" data-testid="home-stand">
			<h2 className={headingClassName}>
				{t("stand.groupYou")}
				{waiting > 0 ? <span className="ml-2 tabular-nums text-passive">{waiting}</span> : null}
			</h2>
			<HomeWaitingLine covered={covered} />
			{stand.isError ? <p className="text-sm text-destructive" role="alert">{t("stand.loadFailed")}</p> : null}
			{waiting + more === 0 && !stand.isError ? <p className="text-sm text-passive" data-testid="home-stand-empty">{t("stand.empty")}</p> : null}
			{more > 0 ? <p className="text-sm text-muted-foreground" data-testid="home-stand-more">{t("stand.home.more", { count: more })}</p> : null}
			{target ? (
				<Button data-testid="home-stand-open" onClick={openStand} size="sm" variant="secondary">
					{t("stand.home.open")}
				</Button>
			) : null}
		</section>
	);
}
