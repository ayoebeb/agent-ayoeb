import { useState, type FormEvent } from "react";
import { describeError } from "../lib/api";
import { useBackToClose } from "../lib/back";
import { useProjects, useStartTask } from "../lib/queries";

/** Pick a project, write the task, start it. */
export function NewTaskSheet({ onClose }: { onClose: () => void }) {
	useBackToClose(true, onClose);
	const projects = useProjects();
	const start = useStartTask();
	const choices = (projects.data ?? []).filter((project) => project.kind !== "scratch" && !project.folderMissing);
	const [projectId, setProjectId] = useState("");
	const [brief, setBrief] = useState("");
	const selected = projectId || choices[0]?.id || "";

	async function submit(event: FormEvent) {
		event.preventDefault();
		const task = brief.trim();
		if (!selected || !task || start.isPending) return;
		try {
			await start.mutateAsync({ projectId: selected, brief: task });
			onClose();
		} catch {
			// The error shows below, and the task text stays in the box.
		}
	}

	return (
		<div aria-label="New task" aria-modal="true" className="pwa-overlay" role="dialog">
			<header className="pwa-overlay-header">
				<button className="pwa-back" onClick={onClose} type="button">
					‹ Back
				</button>
				<span className="pwa-overlay-title">New task</span>
			</header>
			<form className="pwa-overlay-body" onSubmit={(event) => void submit(event)}>
				<label htmlFor="pwa-task-project">Project</label>
				<select disabled={choices.length === 0} id="pwa-task-project" onChange={(event) => setProjectId(event.target.value)} value={selected}>
					{choices.map((project) => (
						<option key={project.id} value={project.id}>
							{project.name}
						</option>
					))}
				</select>
				{projects.isSuccess && choices.length === 0 ? <p className="pwa-muted">There is no project on this PC yet.</p> : null}
				<label htmlFor="pwa-task-brief">Task</label>
				<textarea id="pwa-task-brief" onChange={(event) => setBrief(event.target.value)} placeholder="What should the worker do?" rows={7} value={brief} />
				{start.isError ? <p className="pwa-error" role="alert">{describeError(start.error)}</p> : null}
				<button className="pwa-button pwa-button-primary pwa-button-big" disabled={!selected || !brief.trim() || start.isPending} type="submit">
					{start.isPending ? "Starting…" : "Start"}
				</button>
			</form>
		</div>
	);
}
