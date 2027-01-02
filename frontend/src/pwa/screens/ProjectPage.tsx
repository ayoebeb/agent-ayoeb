import { useEffect, useMemo, useRef, useState } from "react";
import { Icon, Spinner } from "../components/Icon";
import { Page } from "../components/Page";
import { isOpenRun, runBadge } from "../lib/autopilot";
import { autoLabel, autoTitle, categoryLabel } from "../lib/labels";
import { useNav } from "../lib/nav";
import { useOpener } from "../lib/open-context";
import { useAppSession } from "../lib/session-context";
import { useOrchestrators, useProjects, useWorkers } from "../lib/queries";
import { statusTone } from "../lib/status";
import { running } from "../lib/time";
import { useVoorJou } from "../lib/use-voor-jou";
import type { SessionView } from "../lib/api";
import { onFirstUserAction, userHasActed } from "../../renderer/lib/user-acted";

type Entry = { key: string; name: string; sessionId: string; path?: string; page?: string; at: string };

/** De bestanden en pagina's die de agents van een project maakten, nieuwste eerst. */
export function projectFiles(sessions: SessionView[]): Entry[] {
	const entries: Entry[] = [];
	for (const session of sessions) {
		for (const file of session.artifactFiles ?? []) entries.push({ key: `${session.id}:${file.path}`, name: file.name, sessionId: session.id, path: file.path, at: file.updatedAt });
		if (session.previewUrl) entries.push({ key: `${session.id}:page`, name: session.displayName || "Pagina", sessionId: session.id, page: session.previewUrl, at: session.updatedAt });
	}
	return entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** Eén project: wat er wacht, wat loopt, en de bestanden. Hier start je ook een nieuwe taak. */
export function ProjectPage({ projectId }: { projectId: string }) {
	const nav = useNav();
	const opener = useOpener();
	const projects = useProjects();
	const orchestrators = useOrchestrators();
	const workers = useWorkers();
	const { model, runs, now } = useVoorJou();
	// "Waar was ik": na drie dagen weg één regel over het laatste werk en de volgende stap. Alleen een project dat jij opent telt als bezoek. De regel blijft staan tot je hem sluit of opent waar hij naar wijst.
	const { api } = useAppSession();
	const [returnLine, setReturnLine] = useState<{ line: string; target?: { kind: string; projectId: string; id: string } }>();
	const asked = useRef<string>(undefined);
	useEffect(() => {
		const ask = (opened: boolean) =>
			void Promise.resolve()
				.then(() => api.post<{ line?: string; target?: { kind: string; projectId: string; id: string } }>(`/api/v1/assistant/projects/${encodeURIComponent(projectId)}/visit`, { opened }))
				.then((answer) => {
					if (answer.line) setReturnLine({ line: answer.line, target: answer.target });
				})
				.catch(() => undefined);
		if (asked.current !== projectId) {
			asked.current = projectId;
			setReturnLine(undefined);
			ask(userHasActed());
		}
		// De app kwam vanzelf op dit project terug: zodra je iets aanraakt ben je er echt.
		return onFirstUserAction(() => ask(true));
	}, [api, projectId]);
	const closeLine = () => {
		setReturnLine(undefined);
		void Promise.resolve()
			.then(() => api.post(`/api/v1/assistant/projects/${encodeURIComponent(projectId)}/visit/close`))
			.catch(() => undefined);
	};
	const project = projects.data?.find((entry) => entry.id === projectId);
	const name = project?.name ?? "Project";
	const chat = orchestrators.data?.find((session) => session.projectId === projectId);
	const mine = useMemo(() => (workers.data ?? []).filter((worker) => worker.projectId === projectId), [workers.data, projectId]);
	const waits = model.waits.filter((wait) => (wait.type === "item" ? wait.item.projectId : wait.auto.projectId) === projectId);
	// Een tik op de regel opent de kaart, of anders de chat waar hij naar wijst, en sluit de regel.
	const openLine = () => {
		const target = returnLine?.target;
		closeLine();
		if (!target) return;
		if (target.kind === "session") {
			nav.openChat(target.id, undefined, target.projectId);
			return;
		}
		const wait = model.waits.find((entry) => entry.type === "item" && entry.item.projectId === target.projectId && entry.item.id === target.id);
		if (wait) nav.openItem(wait.key);
	};
	const busy = mine.filter((worker) => statusTone(worker.status) === "working");
	const myRuns = (runs.data ?? []).filter((run) => run.projectId === projectId && isOpenRun(run));
	const files = useMemo(() => projectFiles([...(chat ? [chat] : []), ...mine]), [chat, mine]);

	return (
		<Page
			label={name}
			right={
				<button aria-label="Nieuwe taak" className="pwa-ib" onClick={() => nav.openSheet({ kind: "new-task", projectId })} type="button">
					<Icon name="plus" />
				</button>
			}
			title={name}
		>
			{returnLine ? (
				<div className="pwa-gr" role="status">
					{returnLine.target ? (
						<button className="pwa-li" data-plain onClick={openLine} type="button">
							<span className="pwa-li-x">{returnLine.line}</span>
							<Icon name="go" small />
						</button>
					) : (
						<div className="pwa-li" data-plain>
							<span className="pwa-li-x">{returnLine.line}</span>
						</div>
					)}
					<button className="pwa-li pwa-mu" data-plain onClick={closeLine} type="button">Sluiten</button>
				</div>
			) : null}
			{chat ? (
				<div style={{ padding: "0 16px 4px" }}>
					<button className="pwa-bt" data-p onClick={() => nav.openChat(chat.id, name, projectId)} type="button">
						<Icon name="chats" />
						Open de chat
					</button>
				</div>
			) : null}

			{waits.length > 0 ? (
				<>
					<h2 className="pwa-h2">Wacht op jou</h2>
					<div className="pwa-gr">
						{waits.map((wait) => (
							<button className="pwa-li" data-plain key={wait.key} onClick={() => nav.openItem(wait.key)} type="button">
								<i className="pwa-dot" data-w />
								<span className="pwa-li-x">
									{wait.type === "item" ? wait.item.title : autoTitle(wait.auto)}
									<small>{wait.type === "item" ? categoryLabel(wait.item) : autoLabel(wait.auto)}</small>
								</span>
								<Icon name="go" small />
							</button>
						))}
					</div>
				</>
			) : null}

			<h2 className="pwa-h2">Loopt nu</h2>
			<div className="pwa-gr">
				{busy.length + myRuns.length === 0 ? <div className="pwa-li pwa-mu" data-plain>Er loopt nu niets.</div> : null}
				{myRuns.map((run) => (
					<button className="pwa-li" data-plain key={run.id} onClick={() => nav.openChat(run.sessionId, name, projectId)} type="button">
						<Spinner />
						<span className="pwa-li-x">{runBadge(run)}</span>
					</button>
				))}
				{busy.map((worker) => (
					<button className="pwa-li" data-plain key={worker.id} onClick={() => nav.openChat(worker.id, worker.displayName || undefined, projectId)} type="button">
						<Spinner />
						<span className="pwa-li-x">{worker.displayName || "Taak"}</span>
						<time>{running(worker.createdAt, now)}</time>
					</button>
				))}
			</div>

			<h2 className="pwa-h2">Bestanden</h2>
			<div className="pwa-gr">
				{files.length === 0 ? <div className="pwa-li pwa-mu" data-plain>Nog geen bestanden.</div> : null}
				{files.map((file) => (
					<button
						className="pwa-li"
						key={file.key}
						onClick={() => (file.path ? nav.openFile({ source: "artifact", sessionId: file.sessionId, path: file.path }, file.name) : opener.openLink(file.page ?? "", { sessionId: file.sessionId }))}
						type="button"
					>
						<span className="pwa-fi-ic"><Icon name={file.path ? "file" : "globe"} /></span>
						<span className="pwa-li-x">{file.name}</span>
						<Icon name="go" small />
					</button>
				))}
			</div>
		</Page>
	);
}
