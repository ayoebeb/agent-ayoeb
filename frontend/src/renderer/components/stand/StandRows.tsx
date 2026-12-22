import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { ReactNode } from "react";
import { useOpenStandExplanation } from "../../hooks/useOpenStandExplanation";
import { compactAge } from "../../lib/crew";
import { sessionNavigateTarget } from "../../lib/navigate-to-session";
import { getSessionStatusDotView, getSessionStatusView } from "../../lib/session-presentation";
import type { StandAutoItem, StandItem } from "../../lib/stand";
import { LOCAL_HOST } from "../../lib/hosts";
import { cn } from "../../lib/utils";
import { toSessionStatus } from "../../types/workspace";
import { Badge } from "../ui/badge";
import { Pressable } from "../ui/pressable";
import { WaitingWorkerRequest } from "./PendingRequest";
import { ItemLink } from "./StandItemCard";

type RowProps = {
	now: number;
	/** Name the project, for a list that spans several. */
	showProject?: boolean;
	/** The linked computer the item is from. */
	hostLabel?: string;
};

/** One compact line of the Stand: a status dot, what it is, who, and a short status. */
function Row({ dot, title, meta, line, onOpen, children, testId }: {
	dot: string;
	title: string;
	meta: ReactNode;
	line?: string;
	onOpen?: () => void;
	children?: ReactNode;
	testId: string;
}) {
	const titleClass = "min-w-0 flex-1 truncate text-control font-medium text-foreground";
	return (
		<li className="px-3 py-2" data-testid={testId}>
			<div className="flex min-w-0 items-center gap-2">
				<span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", dot)} />
				{onOpen ? (
					<Pressable className={cn(titleClass, "focus-visible:outline-2 focus-visible:outline-ring")} onClick={onOpen} title={title}>
						{title}
					</Pressable>
				) : (
					<span className={titleClass} title={title}>{title}</span>
				)}
			</div>
			<div className="pl-4">
				{line ? <p className="line-clamp-2 break-words text-sm text-muted-foreground" title={line}>{line}</p> : null}
				<p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-passive">{meta}</p>
			</div>
			{children}
		</li>
	);
}

function Meta({ projectName, hostLabel, who, since, now }: {
	projectName?: string;
	hostLabel?: string;
	who?: string;
	since?: string;
	now: number;
}) {
	const { t } = useTranslation();
	const age = since ? compactAge(now - Date.parse(since)) : undefined;
	return (
		<>
			{projectName ? <Badge className="max-w-full"><span className="truncate">{projectName}</span></Badge> : null}
			{hostLabel ? <span className="min-w-0 truncate">{hostLabel}</span> : null}
			{who ? <span className="min-w-0 truncate">{who}</span> : null}
			{age ? <span className="tabular-nums">{t(`crew.age.${age.unit}`, { count: age.count })}</span> : null}
		</>
	);
}

/** An item an orchestrator listed as running, or waiting on someone else. */
export function StandOthersRow({ item, now, showProject, hostLabel }: RowProps & { item: StandItem }) {
	const openExplanation = useOpenStandExplanation();
	return (
		<Row
			dot="bg-status-working"
			line={item.detail || undefined}
			meta={<Meta hostLabel={hostLabel} now={now} projectName={showProject ? item.projectName : undefined} since={item.updatedAt} who={item.who} />}
			onOpen={() => openExplanation(item)}
			testId="stand-others-row"
			title={item.title}
		>
			{item.link ? <ItemLink className="pl-4" link={item.link} remoteHost={item.hostId === LOCAL_HOST ? undefined : item.hostId} /> : null}
		</Row>
	);
}

/** A fact AO derived itself, worded in the user's language. */
export function StandAutoRow({ item, now, showProject, hostLabel }: RowProps & { item: StandAutoItem }) {
	const { t, i18n } = useTranslation();
	const navigate = useNavigate();
	const status = item.status ? toSessionStatus(item.status) : undefined;
	const resumes = item.resumesAt
		? t("stand.auto.resumes", { time: new Intl.DateTimeFormat(i18n.language, { hour: "2-digit", minute: "2-digit" }).format(new Date(item.resumesAt)) })
		: undefined;
	let title = item.title;
	let parts: (string | undefined)[] = [];
	let dot = item.group === "you" ? "bg-status-needs-you" : "bg-muted-foreground";
	switch (item.kind) {
		case "orchestrator_input":
			title = t("stand.auto.orchestratorInput");
			break;
		case "usage_prompt":
			title = t("stand.auto.usagePrompt", { limit: item.title });
			parts = [resumes];
			break;
		case "autopilot_parked":
			parts = [t("stand.auto.parked"), item.detail || undefined];
			break;
		case "autonomous": {
			// Detail is "round/limit" for a working run, or "paused" / "parked"; the wording
			// is the same the top bar and the sidebar use for the run.
			const [current, max] = item.detail.split("/");
			parts = [
				item.detail === "parked"
					? t("autopilot.badge.parked")
					: item.detail === "paused"
						? t("autopilot.badge.paused")
						: t("autopilot.badge.running", { current, max }),
			];
			dot = item.group === "you" ? "bg-status-needs-you" : item.detail === "paused" ? "bg-status-in-review" : "bg-status-working";
			break;
		}
		default: {
			if (status) {
				dot = getSessionStatusDotView({ status }, t).className;
				parts.push(getSessionStatusView(status, t).label);
			}
			if (item.pr) parts.push(`${t("pr.short")} #${item.pr.number}`, ciLabel(item.pr.ci, t), reviewLabel(item.pr.review, t));
			if (item.review === "running") parts.push(t("stand.auto.aoReviewRunning"));
			if (item.review === "paused") parts.push(t("stand.auto.aoReviewPaused"));
			parts.push(resumes);
		}
	}
	const sessionId = item.sessionId;
	const open = sessionId ? () => void navigate(sessionNavigateTarget(item.projectId, sessionId, item.hostId)) : undefined;
	return (
		<Row
			dot={dot}
			line={parts.filter(Boolean).join(" · ") || undefined}
			meta={<Meta hostLabel={hostLabel} now={now} projectName={showProject ? item.projectName : undefined} since={item.since ?? undefined} who={item.who} />}
			onOpen={open}
			testId="stand-auto-row"
			title={title}
		>
			{item.kind === "worker" && item.status === "needs_input" && sessionId && open ? (
				<WaitingWorkerRequest harness={item.who} hostId={item.hostId === LOCAL_HOST ? undefined : item.hostId} onOpenChat={open} sessionId={sessionId} />
			) : null}
		</Row>
	);
}

function ciLabel(ci: string, t: TFunction): string | undefined {
	if (ci === "passing") return t("stand.auto.ciPassing");
	if (ci === "failing") return t("stand.auto.ciFailing");
	if (ci === "pending") return t("stand.auto.ciPending");
	return undefined;
}

function reviewLabel(review: string, t: TFunction): string | undefined {
	if (review === "approved") return t("stand.auto.reviewApproved");
	if (review === "changes_requested") return t("stand.auto.reviewChanges");
	if (review === "review_required") return t("stand.auto.reviewRequired");
	return undefined;
}
