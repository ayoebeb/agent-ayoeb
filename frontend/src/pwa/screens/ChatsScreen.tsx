import { ErrorNotice } from "../components/ErrorNotice";
import { Header } from "../components/Header";
import { Icon, Spinner } from "../components/Icon";
import { ListSkeleton } from "../components/ListSkeleton";
import { type SessionView } from "../lib/api";
import { runBadge, runForSession, useAutopilotRuns, type AutopilotRun } from "../lib/autopilot";
import { useLastMessage, useNow, useOrchestrators, useProjects } from "../lib/queries";
import { ago } from "../lib/time";
import { statusTone } from "./WorkersScreen";

type ChatRow = { session: SessionView; title: string };

/** One chat per project: the orchestrator of each project on this PC. Chats that need you come first. */
export function ChatsScreen({ onOpen }: { onOpen: (sessionId: string, title: string) => void }) {
	const orchestrators = useOrchestrators();
	const projects = useProjects();
	const runs = useAutopilotRuns();
	const now = useNow();
	const names = new Map((projects.data ?? []).map((project) => [project.id, project.name]));
	const needs = (session: SessionView) => {
		const tone = statusTone(session.status);
		return tone === "needs" || tone === "bad" || runForSession(runs.data, session.id)?.state === "parked";
	};
	const rows: ChatRow[] = (orchestrators.data ?? [])
		.map((session) => ({ session, title: (session.projectId && names.get(session.projectId)) || session.displayName || session.projectId || session.id }))
		.sort((a, b) => Number(needs(b.session)) - Number(needs(a.session)) || Date.parse(b.session.lastEventAt) - Date.parse(a.session.lastEventAt));

	return (
		<>
			<Header title="Chats" />
			<div className="pwa-scroll">
				{orchestrators.isError ? <ErrorNotice error={orchestrators.error} onRetry={() => void orchestrators.refetch()} retrying={orchestrators.isFetching} /> : null}
				{orchestrators.isPending ? <ListSkeleton /> : null}
				{!orchestrators.isPending && rows.length === 0 && !orchestrators.isError ? (
					<div className="pwa-empty">
						<span aria-hidden="true" className="pwa-empty-ring"><Icon name="chats" size={44} /></span>
						<h2>No chats yet</h2>
						<p>No project chats on this PC yet. Add a project in Ayo on your PC and its chat shows up here.</p>
					</div>
				) : null}
				<ul className="pwa-list">
					{rows.map(({ session, title }) => (
						<li key={session.id}>
							<ChatListRow needsYou={needs(session)} now={now} onOpen={() => onOpen(session.id, title)} run={runForSession(runs.data, session.id)} session={session} title={title} />
						</li>
					))}
				</ul>
				<p className="pwa-footnote">Only projects on this PC are shown. Projects on other computers are not on the phone yet.</p>
			</div>
		</>
	);
}

/** One line of a message without the Markdown marks, so a list row reads like words, not like source. */
function plainText(text: string): string {
	return text
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
		.replace(/[*_`~]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function ChatListRow({ session, title, now, run, needsYou, onOpen }: { session: SessionView; title: string; now: number; run: AutopilotRun | undefined; needsYou: boolean; onOpen: () => void }) {
	const last = useLastMessage(session.id);
	const message = last.data;
	const preview = message ? `${message.role === "user" ? "You: " : ""}${plainText(message.text)}` : "";
	const tone = statusTone(session.status);
	return (
		<button className="pwa-row-button" onClick={onOpen} type="button">
			<span className="pwa-row-lead">
				{tone === "working" && !needsYou ? <Spinner /> : <span aria-hidden="true" className="pwa-status-dot" data-tone={needsYou ? "needs" : "idle"} />}
			</span>
			<span className="pwa-row-main">
				<span className="pwa-row-title">{title}</span>
				{run ? <span className="pwa-run-chip" data-state={run.state}>{runBadge(run)}</span> : null}
				<span className="pwa-row-sub">{preview || "No messages yet"}</span>
			</span>
			<span className="pwa-row-time">{ago(message?.createdAt ?? session.lastEventAt, now)}</span>
		</button>
	);
}
