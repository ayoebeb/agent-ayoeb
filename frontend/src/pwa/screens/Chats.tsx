import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ErrorNotice } from "../components/ErrorNotice";
import { Icon, Spinner } from "../components/Icon";
import { Leeg } from "../components/Leeg";
import { Mark } from "../components/Mark";
import { Offline } from "../components/Offline";
import { Skeleton } from "../components/Skeleton";
import type { ConversationMessage, SessionView } from "../lib/api";
import { runBadge, runForSession, useAutopilotRuns, type AutopilotRun } from "../lib/autopilot";
import { useNav } from "../lib/nav";
import { useLastMessage, useOrchestrators, useProjects, useWorkers } from "../lib/queries";
import { isNewSince, useSeen } from "../lib/seen";
import { isFinished, statusTone } from "../lib/status";
import { useVisible } from "../lib/use-visible";

/** Eén regel van een bericht zonder Markdown-tekens, zodat een rij als woorden leest. */
export function plainText(text: string): string {
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
		.replace(/[*_`~]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

type Row = { session: SessionView; title: string; project: string; worker: boolean };

/** Alle chats: die van je projecten, en de agents die voor je werken. Zoeken kan op naam en op het laatste bericht. */
export function Chats() {
	const orchestrators = useOrchestrators();
	const workers = useWorkers();
	const projects = useProjects();
	const runs = useAutopilotRuns();
	const queryClient = useQueryClient();
	const [query, setQuery] = useState("");
	const [doneOpen, setDoneOpen] = useState(false);
	const names = useMemo(() => new Map((projects.data ?? []).map((project) => [project.id, project.name])), [projects.data]);
	const q = query.trim().toLocaleLowerCase("nl-NL");

	const needs = (session: SessionView) => {
		const tone = statusTone(session.status);
		return tone === "needs" || tone === "bad" || runForSession(runs.data, session.id)?.state === "parked";
	};
	const order = (a: Row, b: Row) => Number(needs(b.session)) - Number(needs(a.session)) || Date.parse(b.session.lastEventAt) - Date.parse(a.session.lastEventAt);
	const matches = (row: Row) => {
		if (!q) return true;
		const last = queryClient.getQueryData<ConversationMessage | null>(["last-message", row.session.id]);
		return `${row.title} ${row.project} ${last ? plainText(last.text) : ""}`.toLocaleLowerCase("nl-NL").includes(q);
	};
	const chats: Row[] = (orchestrators.data ?? [])
		.map((session): Row => ({ session, project: (session.projectId && names.get(session.projectId)) || session.displayName || "Project", title: (session.projectId && names.get(session.projectId)) || session.displayName || session.projectId || "Chat", worker: false }))
		.filter(matches)
		.sort(order);
	const agents: Row[] = (workers.data ?? [])
		.map((session): Row => ({ session, project: (session.projectId && names.get(session.projectId)) || "", title: session.displayName || "Taak", worker: true }))
		.filter(matches)
		.sort(order);
	const active = agents.filter((row) => !isFinished(row.session.status));
	const finished = agents.filter((row) => isFinished(row.session.status));
	const loading = orchestrators.isPending && workers.isPending;
	const nothing = chats.length + agents.length === 0;

	return (
		<>
			<Offline />
			<div className="pwa-sr">
				<Icon name="search" small />
				<input aria-label="Zoek een chat" autoComplete="off" enterKeyHint="search" onChange={(event) => setQuery(event.target.value)} placeholder="Zoek een chat" type="search" value={query} />
			</div>
			{orchestrators.isError && !orchestrators.data ? <ErrorNotice error={orchestrators.error} onRetry={() => void orchestrators.refetch()} retrying={orchestrators.isFetching} /> : null}
			{loading ? <Skeleton /> : null}
			{!loading && nothing && !orchestrators.isError ? (
				q ? (
					<Leeg title="Niets gevonden">Probeer een ander woord.</Leeg>
				) : (
					<Leeg title="Nog geen chats">Voeg op je pc een project toe in Ayo, dan staat zijn chat hier.</Leeg>
				)
			) : null}

			{chats.length > 0 ? (
				<div className="pwa-gr pwa-long">
					{chats.map((row) => (
						<ChatRow key={row.session.id} needsYou={needs(row.session)} row={row} run={runForSession(runs.data, row.session.id)} searching={q.length > 0} />
					))}
				</div>
			) : null}
			{active.length > 0 ? (
				<>
					<h2 className="pwa-h2">Agents</h2>
					<div className="pwa-gr pwa-long">
						{active.map((row) => (
							<ChatRow key={row.session.id} needsYou={needs(row.session)} row={row} run={runForSession(runs.data, row.session.id)} searching={q.length > 0} />
						))}
					</div>
				</>
			) : null}
			{finished.length > 0 ? (
				<>
					<h2 className="pwa-h2">
						<button aria-expanded={doneOpen} className="pwa-ln" onClick={() => setDoneOpen(!doneOpen)} style={{ margin: 0, color: "inherit", fontSize: "inherit" }} type="button">
							Klaar ({finished.length})
							<span style={{ transform: doneOpen ? "rotate(180deg)" : undefined, display: "inline-flex" }}>
								<Icon name="down" small />
							</span>
						</button>
					</h2>
					{doneOpen || q ? (
						<div className="pwa-gr pwa-long">
							{finished.map((row) => (
								<ChatRow key={row.session.id} needsYou={false} row={row} run={undefined} searching={q.length > 0} />
							))}
						</div>
					) : null}
				</>
			) : null}
		</>
	);
}

/** Wat er onder de naam staat als er geen laatste bericht is: "geen berichten" alleen als het antwoord leeg terugkwam. */
function emptyLine(last: { data: unknown; isError: boolean }): string {
	if (last.data === null) return "Nog geen berichten";
	if (last.isError) return "Het laatste bericht kon niet worden geladen";
	return "\u00a0";
}

function ChatRow({ row, run, needsYou, searching }: { row: Row; run: AutopilotRun | undefined; needsYou: boolean; searching: boolean }) {
	const nav = useNav();
	const seen = useSeen();
	const [ref, visible] = useVisible<HTMLButtonElement>();
	const last = useLastMessage(row.session.id, visible || searching);
	const message = last.data;
	const tone = statusTone(row.session.status);
	const fresh = message?.role === "assistant" && isNewSince(seen, row.session.id, Date.parse(message.createdAt));
	const preview = message ? `${message.role === "user" ? "Jij: " : ""}${plainText(message.text)}` : "";
	const state = tone === "working" && !needsYou ? "agent werkt" : needsYou ? "wacht op jou" : fresh ? "nieuw bericht" : "";
	return (
		<button aria-label={`${row.title}${state ? `, ${state}` : ""}`} className="pwa-li" data-tall onClick={() => nav.openChat(row.session.id, row.title, row.session.projectId)} ref={ref} type="button">
			<Mark id={row.session.projectId ?? row.session.id} name={row.worker ? row.project || row.title : row.title} />
			<span className="pwa-li-x">
				<b>{row.title}</b>
				{run ? (
					<small style={{ color: "var(--ok)" }}>{runBadge(run)}</small>
				) : null}
				<small>{preview || (row.worker ? row.project : emptyLine(last))}</small>
			</span>
			{tone === "working" && !needsYou ? <Spinner /> : needsYou ? <i className="pwa-dot" data-w title="Wacht op jou" /> : fresh ? <i className="pwa-dot" data-new title="Nieuw" /> : null}
		</button>
	);
}
