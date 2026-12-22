import { Header } from "../components/Header";
import { describeError, type SessionView } from "../lib/api";
import { useLastMessage, useNow, useOrchestrators, useProjects } from "../lib/queries";
import { ago } from "../lib/time";

type ChatRow = { session: SessionView; title: string };

/** One chat per project: the orchestrator of each project on this PC. */
export function ChatsScreen({ onOpen }: { onOpen: (sessionId: string, title: string) => void }) {
	const orchestrators = useOrchestrators();
	const projects = useProjects();
	const now = useNow();
	const names = new Map((projects.data ?? []).map((project) => [project.id, project.name]));
	const rows: ChatRow[] = (orchestrators.data ?? [])
		.map((session) => ({ session, title: (session.projectId && names.get(session.projectId)) || session.displayName || session.projectId || session.id }))
		.sort((a, b) => Date.parse(b.session.lastEventAt) - Date.parse(a.session.lastEventAt));

	return (
		<>
			<Header title="Chats" />
			<div className="pwa-scroll">
				{orchestrators.isError ? <p className="pwa-error" role="alert">{describeError(orchestrators.error)}</p> : null}
				{orchestrators.isPending ? <p className="pwa-muted pwa-pad">Loading…</p> : null}
				{!orchestrators.isPending && rows.length === 0 && !orchestrators.isError ? <p className="pwa-empty">No project chats on this PC yet.</p> : null}
				<ul className="pwa-list">
					{rows.map(({ session, title }) => (
						<li key={session.id}>
							<ChatListRow now={now} onOpen={() => onOpen(session.id, title)} session={session} title={title} />
						</li>
					))}
				</ul>
				<p className="pwa-footnote">Only projects on this PC are shown. Projects on other computers are not on the phone yet.</p>
			</div>
		</>
	);
}

function ChatListRow({ session, title, now, onOpen }: { session: SessionView; title: string; now: number; onOpen: () => void }) {
	const last = useLastMessage(session.id);
	const message = last.data;
	const preview = message ? `${message.role === "user" ? "You: " : ""}${message.text.replace(/\s+/g, " ").trim()}` : "";
	return (
		<button className="pwa-row-button" onClick={onOpen} type="button">
			<span className="pwa-row-main">
				<span className="pwa-row-title">{title}</span>
				<span className="pwa-row-sub">{preview || "No messages yet"}</span>
			</span>
			<span className="pwa-row-time">{ago(message?.createdAt ?? session.lastEventAt, now)}</span>
		</button>
	);
}
