import { useState } from "react";
import { ErrorNotice } from "../components/ErrorNotice";
import { Header } from "../components/Header";
import { Icon, Spinner } from "../components/Icon";
import { ListSkeleton } from "../components/ListSkeleton";
import { type SessionView } from "../lib/api";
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

type Group = "needs" | "working" | "ready" | "other" | "done";
const GROUPS: { id: Group; label: string }[] = [
	{ id: "needs", label: "Needs you" },
	{ id: "working", label: "Working" },
	{ id: "ready", label: "Ready" },
	{ id: "other", label: "Other" },
	{ id: "done", label: "Done" },
];

/**
 * Workers that need you come first, then the ones working, then the ones ready to merge.
 * What is merged or finished is "Done", which is closed by default: it is not for you to act on.
 */
export function workerGroup(status: SessionView["status"]): Group {
	switch (status) {
		case "merged":
		case "terminated":
		case "idle":
			return "done";
		case "mergeable":
		case "approved":
			return "ready";
		default:
			break;
	}
	switch (statusTone(status)) {
		case "needs":
		case "bad":
			return "needs";
		case "working":
			return "working";
		default:
			return "other";
	}
}

/** The workers that are running, grouped by what they need from you, and the button that starts a new one. */
export function WorkersScreen({ onOpenChat }: { onOpenChat: (sessionId: string, title: string) => void }) {
	const workers = useWorkers();
	const projects = useProjects();
	const now = useNow();
	const [creating, setCreating] = useState(false);
	const [doneOpen, setDoneOpen] = useState(false);
	const names = new Map((projects.data ?? []).map((project) => [project.id, project.name]));
	const rows = [...(workers.data ?? [])].sort((a, b) => Date.parse(b.lastEventAt) - Date.parse(a.lastEventAt));

	return (
		<>
			<Header title="Workers" />
			<div className="pwa-scroll">
				{workers.isError ? <ErrorNotice error={workers.error} onRetry={() => void workers.refetch()} retrying={workers.isFetching} /> : null}
				{workers.isPending ? <ListSkeleton /> : null}
				{!workers.isPending && rows.length === 0 && !workers.isError ? (
					<div className="pwa-empty">
						<span aria-hidden="true" className="pwa-empty-ring"><Icon name="workers" size={44} /></span>
						<h2>No workers are running</h2>
						<p>Start a task and a worker takes it on.</p>
					</div>
				) : null}
				{GROUPS.map((group) => {
					const inGroup = rows.filter((worker) => workerGroup(worker.status) === group.id);
					if (inGroup.length === 0) return null;
					const folded = group.id === "done";
					const shown = !folded || doneOpen;
					return (
						<section aria-label={group.label} key={group.id}>
							<h2 className="pwa-group">
								{folded ? (
									<button aria-expanded={doneOpen} className="pwa-group-toggle" onClick={() => setDoneOpen(!doneOpen)} type="button">
										<span>
											{group.label} <span className="pwa-chip-count">{inGroup.length}</span>
										</span>
										<span className="pwa-row-go" data-open={doneOpen}><Icon name="down" size={20} /></span>
									</button>
								) : (
									<>
										{group.label} <span className="pwa-chip-count">{inGroup.length}</span>
									</>
								)}
							</h2>
							{shown ? <ul className="pwa-list">
								{inGroup.map((worker) => {
									const project = (worker.projectId && names.get(worker.projectId)) || worker.projectId || "No project";
									const title = worker.displayName || worker.id;
									const tone = statusTone(worker.status);
									return (
										<li key={worker.id}>
											<button className="pwa-row-button" onClick={() => onOpenChat(worker.id, title)} type="button">
												<span className="pwa-row-lead">
													{tone === "working" ? <Spinner /> : tone === "good" ? <span className="pwa-check"><Icon name="check" size={22} /></span> : <span aria-hidden="true" className="pwa-status-dot" data-tone={tone} />}
												</span>
												<span className="pwa-row-main">
													<span className="pwa-row-title pwa-row-title-wrap">{title}</span>
													<span className="pwa-row-sub">
														{project} · {worker.displayStatus}
													</span>
												</span>
												<span className="pwa-row-time">{ago(worker.createdAt, now)}</span>
											</button>
										</li>
									);
								})}
							</ul> : null}
						</section>
					);
				})}
			</div>
			<div className="pwa-dock">
				<button className="pwa-button pwa-button-primary pwa-button-big" onClick={() => setCreating(true)} type="button">
					<Icon name="plus" size={22} />
					New task
				</button>
			</div>
			{creating ? <NewTaskSheet onClose={() => setCreating(false)} /> : null}
		</>
	);
}
