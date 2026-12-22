import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Square, Zap } from "@/components/app-icons";
import { cn } from "@/lib/utils";
import { useAutopilotActions, useAutopilotView } from "../../hooks/useAutopilot";
import { autopilotTone, isOpenAutopilotRun } from "../../lib/autopilot";
import { LOCAL_HOST } from "../../lib/hosts";
import { AutopilotDialog, eventKindText } from "../AutopilotDialog";
import { Button } from "../ui/button";

const TONE_TEXT = {
	working: "text-status-working",
	attention: "text-status-needs-you",
	paused: "text-status-in-review",
	done: "text-status-ready",
	stopped: "text-muted-foreground",
} as const;

/**
 * The orchestrator chat's "Autonomous is running" strip: state and round, the task,
 * what the run did last, the parked items that wait for the owner, and Stop. It
 * reads the same Autopilot view the top bar and the dialog use, so nothing is kept
 * twice; the log and report open in the Autopilot dialog. It renders nothing unless
 * a run is open, and the top bar hides its own badge for this chat while it does.
 *
 * "What it is doing now" is the newest log event of the run (the daemon records no
 * live activity of its own), and the gap the last round left open when there is one.
 */
export function AutonomousRunStrip({ sessionId }: { sessionId: string }) {
	const { t } = useTranslation();
	const { data: view } = useAutopilotView(LOCAL_HOST, sessionId);
	const actions = useAutopilotActions(LOCAL_HOST, sessionId);
	const [logOpen, setLogOpen] = useState(false);
	const run = view?.run;
	if (!view || !run || !isOpenAutopilotRun(run)) return null;

	const tone = autopilotTone(run.state);
	const label = run.state === "running"
		? t("autopilot.badge.running", { current: run.iteration + 1, max: run.maxIterations })
		: run.state === "parked" ? t("autopilot.badge.parked") : t("autopilot.badge.paused");
	const latest = view.events[0];
	const gap = run.lastGap.trim();
	const parked = view.parked.filter((item) => !item.resolvedAt);

	return (
		<section
			aria-label={t("autonomous.strip.aria")}
			className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-surface px-4 py-2 text-xs"
			data-autopilot-state={run.state}
			data-testid="autonomous-strip"
		>
			<div className="flex items-center gap-2">
				<Zap aria-hidden="true" className={cn("size-icon-md shrink-0", TONE_TEXT[tone])} />
				<span className="font-medium text-foreground tabular-nums" data-testid="autonomous-strip-state">{label}</span>
				<span className="ml-auto flex shrink-0 items-center gap-1">
					<Button type="button" size="xs" variant="ghost" onClick={() => setLogOpen(true)}>
						{t("autonomous.strip.log")}
					</Button>
					<Button
						type="button"
						size="xs"
						variant="destructive-ghost"
						aria-label={t("autopilot.stop.aria")}
						data-autopilot-stop=""
						disabled={actions.stop.isPending}
						onClick={() => actions.stop.mutate()}
					>
						<Square aria-hidden="true" className="size-icon-sm" />
						{t("autopilot.stop.label")}
					</Button>
				</span>
			</div>
			<p className="line-clamp-2 break-words text-muted-foreground" data-testid="autonomous-strip-task" title={run.task}>
				{run.task}
			</p>
			{latest ? (
				<p className="break-words text-muted-foreground" data-testid="autonomous-strip-now">
					<span className="font-medium text-foreground">{eventKindText(latest.kind, t)}</span>
					{latest.summary ? <> · {latest.summary}</> : null}
				</p>
			) : null}
			{gap ? (
				<p className="break-words text-muted-foreground" data-testid="autonomous-strip-gap">
					<span className="font-medium text-foreground">{t("autopilot.panel.stillOpen")}</span> · {gap}
				</p>
			) : null}
			{parked.length > 0 ? (
				<ul className="flex flex-col gap-1" aria-label={t("autopilot.panel.parkedTitle")}>
					{parked.map((item) => (
						<li className="flex items-start justify-between gap-3" data-testid="autonomous-strip-parked" key={item.id}>
							<span className="min-w-0 break-words text-foreground">
								<span className="text-status-needs-you">{item.summary}</span>
								{item.detail ? <span className="block text-muted-foreground">{item.detail}</span> : null}
							</span>
							<Button
								type="button"
								size="xs"
								variant="secondary"
								disabled={actions.resolveItem.isPending}
								onClick={() => actions.resolveItem.mutate(item.id)}
							>
								{t("autopilot.panel.markHandled")}
							</Button>
						</li>
					))}
				</ul>
			) : null}
			{actions.stop.error ? (
				<p role="alert" className="text-error">{t("autopilot.error.generic", { message: actions.stop.error.message })}</p>
			) : null}
			{logOpen ? (
				<AutopilotDialog open={logOpen} onOpenChange={setLogOpen} hostId={LOCAL_HOST} sessionId={sessionId} canStart={false} />
			) : null}
		</section>
	);
}
