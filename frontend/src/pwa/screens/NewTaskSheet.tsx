import { useState, type FormEvent, type RefObject } from "react";
import { NEW_TASK_DRAFT_KEY, useDraft } from "../lib/drafts";
import { Icon } from "../components/Icon";
import { describeError } from "../lib/api";
import { useBackToClose } from "../lib/back";
import { usePanel } from "../lib/panel";
import { useProjects, useStartTask } from "../lib/queries";

/** Pick a project from a short list, write the task, start it. */
export function NewTaskSheet({ onClose }: { onClose: () => void }) {
	const panel = usePanel({ kind: "rise", onClose });
	useBackToClose(true, panel.closeFromHistory);
	const projects = useProjects();
	const start = useStartTask();
	const choices = (projects.data ?? []).filter((project) => project.kind !== "scratch" && !project.folderMissing);
	const [projectId, setProjectId] = useState("");
	// The task text is kept as it is typed (Cancel, swipe down and the back gesture keep it); starting the task clears it.
	const { text: brief, change: setBrief, clear: clearBrief } = useDraft(NEW_TASK_DRAFT_KEY);
	const selected = projectId || choices[0]?.id || "";

	async function submit(event: FormEvent) {
		event.preventDefault();
		const task = brief.trim();
		if (!selected || !task || start.isPending) return;
		try {
			await start.mutateAsync({ projectId: selected, brief: task });
			clearBrief();
			panel.close();
		} catch {
			// The error shows below, and the task text stays in the box.
		}
	}

	return (
		<div aria-label="New task" aria-modal="true" className="pwa-overlay pwa-rise" ref={panel.panelRef as RefObject<HTMLDivElement>} role="dialog">
			<header className="pwa-nav" ref={panel.grabRef as RefObject<HTMLElement>}>
				<button className="pwa-back" onClick={panel.close} type="button">
					Cancel
				</button>
				<span className="pwa-nav-title">New task</span>
				<span />
			</header>
			<form className="pwa-form" onSubmit={(event) => void submit(event)}>
				<div className="pwa-form-scroll">
					<fieldset className="pwa-field">
						<legend>Project</legend>
						{projects.isSuccess && choices.length === 0 ? <p className="pwa-muted">There is no project on this PC yet.</p> : null}
						<div aria-label="Project" className="pwa-choice-list" role="radiogroup">
							{choices.map((project) => (
								<label className="pwa-choice" key={project.id}>
									<input checked={selected === project.id} name="pwa-task-project" onChange={() => setProjectId(project.id)} type="radio" value={project.id} />
									<span>{project.name}</span>
									<Icon name="check" size={22} />
								</label>
							))}
						</div>
					</fieldset>
					<div className="pwa-field">
						<label htmlFor="pwa-task-brief">Task</label>
						<textarea id="pwa-task-brief" onChange={(event) => setBrief(event.target.value)} placeholder="What should the worker do?" rows={7} value={brief} />
					</div>
					{start.isError ? <p className="pwa-error" role="alert">{describeError(start.error)}</p> : null}
				</div>
				<div className="pwa-dock">
					<button className="pwa-button pwa-button-primary pwa-button-big" disabled={!selected || !brief.trim() || start.isPending} type="submit">
						{start.isPending ? "Starting…" : "Start"}
					</button>
					<p className="pwa-hint">The worker starts on your PC.</p>
				</div>
			</form>
		</div>
	);
}
