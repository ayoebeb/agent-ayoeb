import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { standItemKey } from "../../renderer/lib/stand-model";
import { AutoCard, ItemCard } from "../components/AnswerCard";
import { ErrorNotice } from "../components/ErrorNotice";
import { Icon } from "../components/Icon";
import { Leeg } from "../components/Leeg";
import { Mark } from "../components/Mark";
import { NotifyInvite } from "../components/NotifyInvite";
import { Offline } from "../components/Offline";
import { Skeleton } from "../components/Skeleton";
import { isOpenRun, runBadge } from "../lib/autopilot";
import { ASSISTANT_PROJECT_ID, autoLabel, autoTitle, categoryLabel, senderName } from "../lib/labels";
import { useAssistantSessionId } from "../lib/assistant";
import { useNav } from "../lib/nav";
import { useProjects, useWorkers } from "../lib/queries";
import { useReach } from "../lib/reach";
import { dayText, running } from "../lib/time";
import { useVoorJou } from "../lib/use-voor-jou";
import type { Wait } from "../lib/voor-jou";
import { statusTone } from "../lib/status";

/** Eén kaart per ding dat op jou wacht, dan wat loopt, en wat je even hebt weggezet. */
export function VoorJou() {
	const nav = useNav();
	const { stand, runs, now, model, data } = useVoorJou();
	const projects = useProjects();
	const workers = useWorkers();
	// Je assistent heeft zijn eigen tabblad: hij staat niet ook nog bij "Loopt nu".
	const assistantId = useAssistantSessionId();
	const { online } = useReach();
	const names = useMemo(() => new Map((projects.data ?? []).map((project) => [project.id, project.name])), [projects.data]);
	const [first, ...rest] = model.waits;
	const openRuns = (runs.data ?? []).filter(isOpenRun);
	const busy = (workers.data ?? []).filter((worker) => statusTone(worker.status) === "working" && worker.id !== assistantId);
	const others = model.others.filter((wait) => wait.type !== "auto" || (wait.auto.sessionId !== assistantId && wait.auto.projectId !== ASSISTANT_PROJECT_ID));
	const empty = !stand.isPending && !stand.isError && model.waits.length === 0;
	const unknown = !data && (stand.isPending || stand.isError);

	return (
		<>
			<Offline />
			{stand.isError && !data && online ? <ErrorNotice error={stand.error} onRetry={() => void stand.refetch()} retrying={stand.isFetching} /> : null}
			{unknown && !stand.isError ? <Skeleton /> : null}
			{!unknown && model.waits.length >= 2 ? (
				<button className="pwa-dk-go" onClick={nav.openDeck} type="button">
					<span className="pwa-dk-go-t">Loop ze door</span>
					<span className="pwa-dk-go-n">{model.waits.length}</span>
					<Icon name="go" small />
				</button>
			) : null}
			{!unknown ? <FirstCard now={now} wait={first} /> : null}
			{empty && !first ? (
				<Leeg title="Niets wacht op jou">Je agents werken door. Ayo laat het hier zien als er iets voor je is.</Leeg>
			) : null}

			{!unknown ? <NotifyInvite /> : null}

			{rest.length > 0 ? (
				<>
					<h2 className="pwa-h2">Daarna</h2>
					<div className="pwa-gr">
						{rest.map((wait) => (
							<WaitRow key={wait.key} onOpen={() => nav.openItem(wait.key)} wait={wait} />
						))}
					</div>
				</>
			) : null}

			{model.info.length > 0 ? (
				<>
					<h2 className="pwa-h2">Ter info</h2>
					<div className="pwa-gr">
						{model.info.map((item) => (
							<button className="pwa-li" key={standItemKey(item)} onClick={() => nav.openItem(standItemKey(item))} type="button">
								<Mark id={item.projectId} name={senderName(item)} />
								<span className="pwa-li-x">
									{item.title}
									<small>{senderName(item)}</small>
								</span>
								<Icon name="go" small />
							</button>
						))}
					</div>
				</>
			) : null}

			{openRuns.length + busy.length + others.length > 0 ? (
				<>
					<h2 className="pwa-h2">Loopt nu</h2>
					<div className="pwa-gr">
						{openRuns.map((run) => (
							<button className="pwa-li" key={run.id} onClick={() => nav.openChat(run.sessionId, names.get(run.projectId), run.projectId)} type="button">
								<Mark id={run.projectId} name={names.get(run.projectId) || run.projectId} />
								<span className="pwa-li-x">
									{runBadge(run)}
									<small>{names.get(run.projectId) || run.projectId}</small>
								</span>
							</button>
						))}
						{busy.map((worker) => (
							<button className="pwa-li" key={worker.id} onClick={() => nav.openChat(worker.id, worker.displayName || undefined, worker.projectId)} type="button">
								<Mark id={worker.projectId ?? worker.id} name={names.get(worker.projectId ?? "") || worker.displayName || "?"} />
								<span className="pwa-li-x">
									{worker.displayName || "Taak"}
									<small>{names.get(worker.projectId ?? "") || worker.projectId}</small>
								</span>
								<time>{running(worker.createdAt, now)}</time>
							</button>
						))}
						{others.map((wait) => (
							<WaitRow key={wait.key} onOpen={() => (wait.type === "item" ? nav.openItem(wait.key) : wait.auto.sessionId && nav.openChat(wait.auto.sessionId, wait.auto.projectName || undefined, wait.auto.projectId))} wait={wait} />
						))}
					</div>
				</>
			) : null}

			{model.later.length > 0 ? (
				<>
					<h2 className="pwa-h2">Later</h2>
					<div className="pwa-gr">
						{model.later.map((item) => (
							<button className="pwa-li" key={standItemKey(item)} onClick={() => nav.openItem(standItemKey(item))} type="button">
								<Mark id={item.projectId} name={senderName(item)} />
								<span className="pwa-li-x">
									{item.title}
									<small>{senderName(item)}</small>
								</span>
								{item.due ? <time>{dayText(item.due)}</time> : null}
							</button>
						))}
					</div>
				</>
			) : null}
		</>
	);
}

/** De kaart bovenaan. Wordt hij beantwoord, dan krimpt hij weg en schuift de rest omhoog. */
function FirstCard({ wait, now }: { wait: Wait | undefined; now: number }) {
	const previous = useRef<Wait | undefined>(undefined);
	const [leaving, setLeaving] = useState<Wait>();
	// Eén vaste functie: een nieuwe bij elke render zou het wegkrimpen steeds opnieuw laten beginnen.
	const done = useCallback(() => setLeaving(undefined), []);
	useEffect(() => {
		const before = previous.current;
		previous.current = wait;
		if (before && before.key !== wait?.key && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) setLeaving(before);
	}, [wait]);
	return (
		<>
			{leaving ? <Leaving key={leaving.key} now={now} onDone={done} wait={leaving} /> : null}
			{wait ? <CardOf key={wait.key} now={now} wait={wait} /> : null}
		</>
	);
}

export function CardOf({ wait, now }: { wait: Wait; now: number }) {
	return wait.type === "item" ? <ItemCard item={wait.item} now={now} /> : <AutoCard auto={wait.auto} now={now} />;
}

/** Het wegkrimpen van een beantwoorde kaart: hoogte en doorzichtigheid, daarna is hij weg. */
function Leaving({ wait, now, onDone }: { wait: Wait; now: number; onDone: () => void }) {
	const el = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const node = el.current;
		if (!node || typeof node.animate !== "function") return onDone();
		const height = node.offsetHeight;
		const animation = node.animate(
			[
				{ height: `${height}px`, opacity: 1, transform: "none" },
				{ height: `${height}px`, opacity: 0, transform: "scale(.95)", offset: 0.45 },
				{ height: "0px", opacity: 0, transform: "scale(.95)", marginBottom: "0px" },
			],
			{ duration: 300, easing: "cubic-bezier(.3,.7,.2,1)", fill: "forwards" },
		);
		animation.onfinish = onDone;
		return () => animation.cancel();
	}, [onDone]);
	return (
		<div aria-hidden="true" inert ref={el} style={{ overflow: "hidden" }}>
			<CardOf now={now} wait={wait} />
		</div>
	);
}

function WaitRow({ wait, onOpen }: { wait: Wait; onOpen: () => void }) {
	const item = wait.type === "item" ? wait.item : undefined;
	const auto = wait.type === "auto" ? wait.auto : undefined;
	const project = item ? senderName(item) : auto ? senderName(auto) : "";
	return (
		<button className="pwa-li" onClick={onOpen} type="button">
			<Mark id={item?.projectId ?? auto?.projectId ?? ""} name={project} />
			<span className="pwa-li-x">
				{item ? item.title : autoTitle(auto!)}
				<small>
					{item ? categoryLabel(item) : autoLabel(auto!)}, {project}
				</small>
			</span>
			<Icon name="go" small />
		</button>
	);
}
