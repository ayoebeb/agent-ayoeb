import { useState } from "react";
import { Header } from "../components/Header";
import { describeError, type SessionView } from "../lib/api";
import { useNow, useProjects, useWorkers } from "../lib/queries";
import { ago } from "../lib/time";
import { NewTaskSheet } from "./NewTaskSheet";

/** The colour of a worker's dot, from what it is doing. */
export function statusTone(status: SessionView["status"]): "working" | "needs" | "bad" | "good" | "idle" {
	switch (status) {
		case "working":
			return "working";
		case "needs_input":
		case "review_pending":
		case "changes_requested":
		case "usage_limit":
			return "needs";
		case "ci_failed":
		case "exited":
			return "bad";
		case "mergeable":
		case "approved":
		case "merged":
			return "good";
		default:
			return "idle";
	}
}

/** The workers that are running, and the button that starts a new one. */
export function WorkersScreen({ onOpenChat }: { onOpenChat: (sessionId: string, title: string) => void }) {
	const workers = useWorkers();
	const projects = useProjects();
	const now = useNow();
	const [creating, setCreating] = useState(false);
	const names = new Map((projects.data ?? []).map((project) => [project.id, project.name]));
	const rows = [...(workers.data ?? [])].sort((a, b) => Date.parse(b.lastEventAt) - Date.parse(a.lastEventAt));

	return (
		<>
			<Header title="Workers" />
			<div className="pwa-scroll">
				<button className="pwa-button pwa-button-primary pwa-button-big pwa-new" onClick={() => setCreating(true)} type="button">
					+ New task
				</button>
				{workers.isError ? <p className="pwa-error" role="alert">{describeError(workers.error)}</p> : null}
				{workers.isPending ? <p className="pwa-muted pwa-pad">Loading…</p> : null}
				{!workers.isPending && rows.length === 0 && !workers.isError ? <p className="pwa-empty">No workers are running.</p> : null}
				<ul className="pwa-list">
					{rows.map((worker) => {
						const project = (worker.projectId && names.get(worker.projectId)) || worker.projectId || "No project";
						const title = worker.displayName || worker.id;
						return (
							<li key={worker.id}>
								<button className="pwa-row-button" onClick={() => onOpenChat(worker.id, title)} type="button">
									<span aria-hidden="true" className="pwa-status-dot" data-tone={statusTone(worker.status)} />
									<span className="pwa-row-main">
										<span className="pwa-row-title">{title}</span>
										<span className="pwa-row-sub">
											{project} · {worker.displayStatus}
										</span>
									</span>
									<span className="pwa-row-time">{ago(worker.createdAt, now)}</span>
								</button>
							</li>
						);
					})}
				</ul>
			</div>
			{creating ? <NewTaskSheet onClose={() => setCreating(false)} /> : null}
		</>
	);
}
