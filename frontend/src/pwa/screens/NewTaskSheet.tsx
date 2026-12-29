import { useRef, useState } from "react";
import { Mark } from "../components/Mark";
import { PhotoPicker, Thumbs } from "../components/Photos";
import { Sheet } from "../components/Sheet";
import { describeError } from "../lib/api";
import { NEW_TASK_DRAFT_KEY, useDraft } from "../lib/drafts";
import { useProjects, useStartTask } from "../lib/queries";
import { NOT_REACHABLE, useReach } from "../lib/reach";
import { showToast } from "../lib/toast";
import { pasteImages, usePhotos } from "../lib/use-photos";

/** Kies een project, schrijf wat er moet gebeuren (met foto's als je wilt) en start. Ayo kiest zelf de agents. */
export function NewTaskSheet({ onClose, projectId }: { onClose: () => void; projectId?: string }) {
	const projects = useProjects();
	const start = useStartTask();
	const { online } = useReach();
	const choices = (projects.data ?? []).filter((project) => project.kind !== "scratch" && !project.folderMissing);
	const [picked, setPicked] = useState(projectId ?? "");
	const selected = choices.find((project) => project.id === picked) ?? choices[0];
	// Wat je schrijft blijft bewaard (Annuleren, naar beneden vegen en het terug-gebaar), tot de taak is gestart.
	const draft = useDraft(NEW_TASK_DRAFT_KEY);
	const photos = usePhotos();
	const box = useRef<HTMLTextAreaElement>(null);
	const [error, setError] = useState<string>();

	async function submit(close: () => void) {
		const brief = draft.text.trim();
		if (!brief) return box.current?.focus();
		if (!selected || start.isPending) return;
		if (!online) return showToast(NOT_REACHABLE, { tone: "error" });
		setError(undefined);
		try {
			await start.mutateAsync({ projectId: selected.id, brief, attachments: photos.photos.map(({ mimeType, data }) => ({ mimeType, data })) });
			draft.clear();
			photos.clear();
			close();
			showToast(`Taak gestart bij ${selected.name}`);
		} catch (failure) {
			setError(describeError(failure));
		}
	}

	return (
		<Sheet
			as="form"
			label="Nieuwe taak"
			onClose={onClose}
			onSubmit={(event) => event.preventDefault()}
		>
			{(close) => (
				<>
					<h2>Nieuwe taak</h2>
					<p className="pwa-card-d">Schrijf wat er moet gebeuren. Ayo kiest zelf de agents.</p>
					<p className="pwa-lb" id="pwa-task-project">Project</p>
					{projects.isSuccess && choices.length === 0 ? <p className="pwa-card-d">Er staat nog geen project op je pc.</p> : null}
					<div aria-labelledby="pwa-task-project" className="pwa-pk" role="group">
						{choices.map((project) => (
							<button aria-pressed={selected?.id === project.id} key={project.id} onClick={() => setPicked(project.id)} type="button">
								<Mark id={project.id} name={project.name} small />
								{project.name}
							</button>
						))}
					</div>
					<label htmlFor="pwa-task">Taak</label>
					<textarea id="pwa-task" onChange={(event) => draft.change(event.target.value)} onPaste={(event) => pasteImages(event, photos.add)} placeholder="Bijvoorbeeld: maak de zoekbalk sneller" ref={box} value={draft.text} />
					<Thumbs items={photos.photos} onRemove={photos.remove} />
					<PhotoPicker onFiles={(files) => void photos.add(files)} />
					{photos.error || error ? <p className="pwa-msg-err" role="alert">{photos.error || error}</p> : null}
					<div className="pwa-ops">
						<button className="pwa-bt" data-p disabled={!selected || start.isPending} onClick={() => void submit(close)} type="button">
							{start.isPending ? "Even starten…" : "Start taak"}
						</button>
					</div>
				</>
			)}
		</Sheet>
	);
}
