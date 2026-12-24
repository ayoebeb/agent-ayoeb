import { useState } from "react";
import { describeError } from "../lib/api";
import {
	EVENT_LABEL,
	isOpenRun,
	runBadge,
	stateText,
	useAutopilotActions,
	type AutopilotEvent,
	type AutopilotView,
} from "../lib/autopilot";
import { useBackToClose } from "../lib/back";
import { useNow } from "../lib/queries";
import { ago } from "../lib/time";
import { Icon, Spinner } from "./Icon";

/** The short word on the chip in a chat's top bar. The full state is its accessible name. */
function chipWord(view: AutopilotView | undefined): string {
	const run = view?.run;
	if (!run || !isOpenRun(run)) return "Autonomous";
	if (run.state === "parked") return "Parked";
	if (run.state === "paused_usage_limit") return "Paused";
	return "Autonomous";
}

/** The Autonomous chip of a chat: it starts a run, or (while one is open) shows its card. */
export function AutopilotChip({ view, onPress }: { view: AutopilotView | undefined; onPress: () => void }) {
	const run = view?.run;
	const open = isOpenRun(run);
	return (
		<button aria-label={run && open ? runBadge(run) : "Autonomous"} className="pwa-mode" data-state={open ? run?.state : undefined} onClick={onPress} type="button">
			<Icon name="bolt" size={18} />
			{chipWord(view)}
		</button>
	);
}

/** Starts an Autonomous run: one task, and what it never does. The text is sent as typed, and stays when the start fails. */
export function AutopilotStartSheet({ sessionId, task, onTask, onClose, onStarted }: { sessionId: string; task: string; onTask: (task: string) => void; onClose: () => void; onStarted: () => void }) {
	useBackToClose(true, onClose);
	const { start } = useAutopilotActions(sessionId);
	const ready = task.trim().length > 0 && !start.isPending;
	return (
		<div className="pwa-sheet-backdrop" onClick={onClose} role="presentation">
			<form
				aria-label="Autonomous"
				aria-modal="true"
				className="pwa-sheet"
				onClick={(event) => event.stopPropagation()}
				onSubmit={(event) => {
					event.preventDefault();
					if (!ready) return;
					start.mutate(task, { onSuccess: onStarted });
				}}
				role="dialog"
			>
				<div aria-hidden="true" className="pwa-grab" />
				<h2>Autonomous</h2>
				<p className="pwa-muted">Give this chat one task. It keeps working on it, without asking you anything, until it is done and checked.</p>
				<div className="pwa-field">
					<label htmlFor="pwa-autopilot-task">Task</label>
					<textarea id="pwa-autopilot-task" onChange={(event) => onTask(event.target.value)} placeholder="Make the importer twice as fast and keep the tests green" rows={4} value={task} />
				</div>
				<p className="pwa-muted pwa-limits">It never spends money, weakens CI, pushes to main without review, deletes outside its workspace, uses admin rights, messages other people or changes credentials. Anything that needs one is parked for you.</p>
				{start.isError ? <p className="pwa-error" role="alert">{describeError(start.error)}</p> : null}
				<button className="pwa-button pwa-button-primary pwa-button-big" disabled={!ready} type="submit">
					<Icon name="bolt" size={22} />
					{start.isPending ? "Starting…" : "Start Autonomous"}
				</button>
				<p className="pwa-hint">You can stop it at any time from this chat.</p>
			</form>
		</div>
	);
}

function Fact({ label, children }: { label: string; children: string }) {
	return (
		<div className="pwa-fact">
			<dt>{label}</dt>
			<dd>{children}</dd>
		</div>
	);
}

function EventLine({ event, now }: { event: AutopilotEvent; now: number }) {
	return (
		<li>
			<span>
				{EVENT_LABEL[event.kind]}
				{event.summary ? ` · ${event.summary}` : ""}
			</span>
			<small>
				{event.kind === "decision" && event.basedOn.length > 0 ? "Based on your past choices. " : ""}
				{event.kind === "decision" && event.confidence === "low" ? "Low confidence: it took the safest option that can be undone. " : ""}
				{ago(event.createdAt, now)}
			</small>
		</li>
	);
}

/**
 * What Autonomous reports for a chat, with the desktop's words: the state, the
 * task, "Done when" and "Still open", the items parked for the person, the log
 * and the return report. Stop asks once. While a run is open the
 * card is one line, so the chat keeps the screen; a parked run opens by itself.
 */
export function AutopilotCard({ view, sessionId, expanded, onToggle, onStart }: { view: AutopilotView; sessionId: string; expanded: boolean; onToggle: () => void; onStart: () => void }) {
	const actions = useAutopilotActions(sessionId);
	const now = useNow();
	const [confirmStop, setConfirmStop] = useState(false);
	const run = view.run;
	if (!run) return null;
	const open = isOpenRun(run);
	const report = view.report;
	const parked = report?.parked ?? view.parked;
	const decisions = report?.decisions ?? [];
	const merged = report?.mergedPrs ?? [];
	const gaps = report?.gaps ?? [];
	const error = [actions.stop, actions.resume, actions.resolveItem, actions.undoDecision].map((mutation) => mutation.error).find(Boolean);
	const busy = actions.stop.isPending || actions.resume.isPending || actions.resolveItem.isPending || actions.undoDecision.isPending;
	const title = open ? runBadge(run) : run.state === "done" ? "Autonomous finished" : "Autonomous stopped";

	return (
		<section aria-label="Autonomous" className="pwa-run" data-state={run.state}>
			<div className="pwa-run-head">
				<button aria-expanded={expanded} className="pwa-run-title" onClick={onToggle} type="button">
					{run.state === "running" ? <Spinner /> : <i aria-hidden="true" className="pwa-dot" data-tone={run.state === "parked" ? "needs" : undefined} />}
					<span>{title}</span>
					<span className="pwa-run-chev" data-open={expanded}><Icon name="down" size={20} /></span>
				</button>
				{open ? (
					<button aria-label="Stop Autonomous" className="pwa-button pwa-button-stop" disabled={actions.stop.isPending || confirmStop} onClick={() => setConfirmStop(true)} type="button">
						<Icon filled name="stop" size={16} />
						Stop
					</button>
				) : (
					<button className="pwa-button pwa-button-secondary" onClick={onStart} type="button">
						Start Autonomous
					</button>
				)}
			</div>
			{confirmStop ? (
				<div aria-label="Confirm" className="pwa-confirm" role="alertdialog">
					<p className="pwa-confirm-title">Stop Autonomous?</p>
					<p className="pwa-muted">Stopping it ends the run and interrupts the current turn.</p>
					<div className="pwa-row">
						<button className="pwa-button pwa-button-secondary" onClick={() => setConfirmStop(false)} type="button">
							Cancel
						</button>
						<button className="pwa-button pwa-button-primary" onClick={() => { setConfirmStop(false); actions.stop.mutate(); }} type="button">
							Stop
						</button>
					</div>
				</div>
			) : null}
			{error ? <p className="pwa-error" role="alert">Autonomous: {describeError(error)}</p> : null}
			{expanded ? (
				<div className="pwa-run-body">
					<p className="pwa-muted" data-testid="autopilot-state">{stateText(run)}</p>
					{parked.length > 0 ? (
						<section aria-label="Waiting for you">
							<h3 className="pwa-group">Waiting for you <span className="pwa-chip-count">{parked.filter((item) => !item.resolvedAt).length}</span></h3>
							<ul className="pwa-parked">
								{parked.map((item) => (
									<li data-testid="autopilot-parked-item" key={item.id}>
										<p className="pwa-parked-title">{item.summary}</p>
										{item.detail ? <p className="pwa-muted">{item.detail}</p> : null}
										{item.resolvedAt ? (
											<span className="pwa-muted">Handled</span>
										) : (
											<button className="pwa-button pwa-button-secondary" disabled={busy} onClick={() => actions.resolveItem.mutate(item.id)} type="button">
												Mark handled
											</button>
										)}
									</li>
								))}
							</ul>
						</section>
					) : null}
					{run.state === "parked" ? (
						<button className="pwa-button pwa-button-primary pwa-button-big" disabled={actions.resume.isPending} onClick={() => actions.resume.mutate()} type="button">
							Continue
						</button>
					) : null}
					<dl className="pwa-facts">
						<Fact label="Task">{run.task}</Fact>
						<Fact label="Done when">{run.criteria.trim() || "Not written yet. The agent writes it in its first turn."}</Fact>
						{open && run.lastGap.trim() ? <Fact label="Still open">{run.lastGap}</Fact> : null}
					</dl>
					{run.permissionsAllowed + run.permissionsDenied > 0 ? (
						<p className="pwa-muted">Permission requests: {run.permissionsAllowed} allowed, {run.permissionsDenied} denied</p>
					) : null}
					{view.warnings.map((warning) => (
						<p className="pwa-muted" key={warning}>{warning}</p>
					))}

					{decisions.length + merged.length + gaps.length > 0 ? (
						<section aria-label="What Autonomous did">
							<h3 className="pwa-group">What Autonomous did</h3>
							{merged.length > 0 ? (
								<>
								<h3 className="pwa-group">Merged pull requests</h3>
								<ul className="pwa-log">
									{merged.map((pr) => (
										<li key={pr.url}>
											<span>{pr.title || pr.url}</span>
										</li>
									))}
								</ul>
								</>
							) : null}
							{decisions.length > 0 ? (
								<>
								<h3 className="pwa-group">Decisions it took instead of asking you</h3>
								<ul className="pwa-log" data-testid="autopilot-decisions">
									{decisions.map((decision) => (
										<li key={decision.id}>
											<span>
												{decision.summary}
												{decision.basedOn.length > 0 ? <small>Based on your past choices</small> : null}
											</span>
											{decision.resolvedAt ? (
												<span className="pwa-muted">Undone</span>
											) : (
												<button className="pwa-button pwa-button-secondary pwa-button-small" disabled={busy} onClick={() => actions.undoDecision.mutate(decision.id)} type="button">
													Undo
												</button>
											)}
										</li>
									))}
								</ul>
								</>
							) : null}
							{gaps.length > 0 ? (
								<>
									<h3 className="pwa-group">Not closed</h3>
									<ul className="pwa-log">
										{gaps.map((gap) => (
											<li key={gap}>
												<span>{gap}</span>
											</li>
										))}
									</ul>
								</>
							) : null}
						</section>
					) : null}

					{view.events.length > 0 ? (
						<section aria-label="Log">
							<h3 className="pwa-group">Log</h3>
							<ul className="pwa-log">
								{view.events.slice(0, 6).map((event) => (
									<EventLine event={event} key={event.id} now={now} />
								))}
							</ul>
						</section>
					) : null}
				</div>
			) : null}
		</section>
	);
}
