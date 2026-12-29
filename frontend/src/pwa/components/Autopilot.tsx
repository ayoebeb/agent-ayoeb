import { useState } from "react";
import { describeError } from "../lib/api";
import { EVENT_LABEL, isOpenRun, runBadge, stateText, useAutopilotActions, type AutopilotEvent, type AutopilotView } from "../lib/autopilot";
import { useNow } from "../lib/queries";
import { ago } from "../lib/time";
import { Icon, Spinner } from "./Icon";
import { Sheet } from "./Sheet";

/** De regel boven de berichten van een chat met Autopilot: één tik opent het blad. */
export function AutopilotStrip({ view, onOpen }: { view: AutopilotView | undefined; onOpen: () => void }) {
	const run = view?.run;
	if (!run || !isOpenRun(run)) return null;
	return (
		<button className="pwa-run" data-state={run.state} onClick={onOpen} type="button">
			{run.state === "running" ? <Spinner /> : <i aria-hidden="true" className="pwa-dot" data-w={run.state === "parked" || undefined} />}
			<span className="pwa-run-title">{runBadge(run)}</span>
			<Icon name="go" small />
		</button>
	);
}

function Fact({ label, children }: { label: string; children: string }) {
	return (
		<div>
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
				{event.kind === "decision" && event.basedOn.length > 0 ? "Gebaseerd op je eerdere keuzes. " : ""}
				{event.kind === "decision" && event.confidence === "low" ? "Niet zeker: het koos de veiligste keuze die terug kan. " : ""}
				{ago(event.createdAt, now)}
			</small>
		</li>
	);
}

/**
 * Het Autopilot-blad van een chat. Zonder lopende ronde: één taak en wat het nooit doet. Met een ronde:
 * de stand, de taak, "Klaar als", wat op jou wacht, wat het zelf besloot (met Ongedaan maken) en het logboek.
 * Stoppen vraagt één keer. De tekst van de taak blijft bij een mislukte start.
 */
export function AutopilotSheet({ sessionId, view, task, onTask, onClose }: { sessionId: string; view: AutopilotView | undefined; task: string; onTask: (task: string) => void; onClose: () => void }) {
	const actions = useAutopilotActions(sessionId);
	const now = useNow();
	const [confirmStop, setConfirmStop] = useState(false);
	const run = view?.run;
	const open = isOpenRun(run);

	if (!run || !open) {
		const ready = task.trim().length > 0 && !actions.start.isPending;
		return (
			<Sheet
				as="form"
				label="Autopilot"
				onClose={onClose}
				onSubmit={(event) => {
					event.preventDefault();
					if (ready) actions.start.mutate(task, { onSuccess: () => { onTask(""); onClose(); } });
				}}
			>
				{(close) => (
					<>
						<h2>Autopilot</h2>
						<p className="pwa-mu">Geef deze chat één taak. Hij werkt door zonder je iets te vragen, tot het klaar en gecontroleerd is.</p>
						<label htmlFor="pwa-ap-task">Taak</label>
						<textarea id="pwa-ap-task" onChange={(event) => onTask(event.target.value)} placeholder="Maak de import twee keer zo snel en laat de tests groen" rows={4} value={task} />
						<p className="pwa-small">Hij geeft nooit geld uit, verzwakt geen controles, zet niets zonder review live, wist niets buiten zijn werkmap, gebruikt geen beheerdersrechten, stuurt niemand berichten en wijzigt geen wachtwoorden. Wat dat nodig heeft, wacht op jou.</p>
						{actions.start.isError ? <p className="pwa-error" role="alert">{describeError(actions.start.error)}</p> : null}
						<div className="pwa-ops">
							<button className="pwa-bt" data-p disabled={!ready} type="submit">
								<Icon name="bolt" />
								{actions.start.isPending ? "Bezig…" : "Start Autopilot"}
							</button>
							<button className="pwa-bt" onClick={close} type="button">Sluiten</button>
						</div>
					</>
				)}
			</Sheet>
		);
	}

	const report = view?.report;
	const parked = report?.parked ?? view?.parked ?? [];
	const decisions = report?.decisions ?? [];
	const merged = report?.mergedPrs ?? [];
	const gaps = report?.gaps ?? [];
	const events = view?.events ?? [];
	const error = [actions.stop, actions.resume, actions.resolveItem, actions.undoDecision].map((mutation) => mutation.error).find(Boolean);
	const busy = actions.stop.isPending || actions.resume.isPending || actions.resolveItem.isPending || actions.undoDecision.isPending;

	return (
		<Sheet label="Autopilot" onClose={onClose}>
			{(close) => (
				<>
					<h2>{runBadge(run)}</h2>
					<p className="pwa-mu" data-testid="autopilot-state">{stateText(run)}</p>
					{error ? <p className="pwa-error" role="alert">Autopilot: {describeError(error)}</p> : null}
					{parked.length > 0 ? (
						<section aria-label="Wacht op jou">
							<h2 className="pwa-h2" style={{ padding: 0 }}>Wacht op jou</h2>
							<ul className="pwa-log">
								{parked.map((item) => (
									<li data-testid="autopilot-parked-item" key={item.id}>
										<span>
											{item.summary}
											{item.detail ? <small>{item.detail}</small> : null}
										</span>
										{item.resolvedAt ? (
											<small>Afgehandeld</small>
										) : (
											<button className="pwa-bt pwa-bt-s" disabled={busy} onClick={() => actions.resolveItem.mutate(item.id)} type="button">Afgehandeld</button>
										)}
									</li>
								))}
							</ul>
						</section>
					) : null}
					{run.state === "parked" ? (
						<button className="pwa-bt" data-p disabled={actions.resume.isPending} onClick={() => actions.resume.mutate()} type="button">Ga door</button>
					) : null}
					<dl className="pwa-facts">
						<Fact label="Taak">{run.task}</Fact>
						<Fact label="Klaar als">{run.criteria.trim() || "Nog niet opgeschreven. De agent doet dat in zijn eerste ronde."}</Fact>
						{run.lastGap.trim() ? <Fact label="Nog open">{run.lastGap}</Fact> : null}
					</dl>
					{run.permissionsAllowed + run.permissionsDenied > 0 ? <p className="pwa-small">Toestemmingen: {run.permissionsAllowed} gegeven, {run.permissionsDenied} geweigerd</p> : null}
					{(view?.warnings ?? []).map((warning) => (
						<p className="pwa-small" key={warning}>{warning}</p>
					))}
					{merged.length > 0 ? (
						<>
							<h2 className="pwa-h2" style={{ padding: 0 }}>Samengevoegd</h2>
							<ul className="pwa-log">{merged.map((pr) => <li key={pr.url}><span>{pr.title || pr.url}</span></li>)}</ul>
						</>
					) : null}
					{decisions.length > 0 ? (
						<>
							<h2 className="pwa-h2" style={{ padding: 0 }}>Besloten zonder jou te vragen</h2>
							<ul className="pwa-log" data-testid="autopilot-decisions">
								{decisions.map((decision) => (
									<li key={decision.id}>
										<span>
											{decision.summary}
											{decision.basedOn.length > 0 ? <small>Gebaseerd op je eerdere keuzes</small> : null}
										</span>
										{decision.resolvedAt ? (
											<small>Teruggedraaid</small>
										) : (
											<button className="pwa-bt pwa-bt-s" disabled={busy} onClick={() => actions.undoDecision.mutate(decision.id)} type="button">Ongedaan maken</button>
										)}
									</li>
								))}
							</ul>
						</>
					) : null}
					{gaps.length > 0 ? (
						<>
							<h2 className="pwa-h2" style={{ padding: 0 }}>Niet dichtgekomen</h2>
							<ul className="pwa-log">{gaps.map((gap) => <li key={gap}><span>{gap}</span></li>)}</ul>
						</>
					) : null}
					{events.length > 0 ? (
						<>
							<h2 className="pwa-h2" style={{ padding: 0 }}>Logboek</h2>
							<ul className="pwa-log">{events.slice(0, 6).map((event) => <EventLine event={event} key={event.id} now={now} />)}</ul>
						</>
					) : null}
					{confirmStop ? (
						<div aria-label="Zeker weten" role="alertdialog">
							<p><b>Autopilot stoppen?</b></p>
							<p className="pwa-mu">Dit beëindigt de ronde en onderbreekt de beurt die nu loopt.</p>
							<div className="pwa-ops">
								<button className="pwa-bt" data-r onClick={() => { setConfirmStop(false); actions.stop.mutate(undefined, { onSuccess: close }); }} type="button">Ja, stop</button>
								<button className="pwa-bt" onClick={() => setConfirmStop(false)} type="button">Nee, terug</button>
							</div>
						</div>
					) : (
						<div className="pwa-ops">
							<button aria-label="Stop Autopilot" className="pwa-bt" data-r disabled={actions.stop.isPending} onClick={() => setConfirmStop(true)} type="button">
								<Icon name="stop" />
								Stop Autopilot
							</button>
							<button className="pwa-bt" onClick={close} type="button">Sluiten</button>
						</div>
					)}
				</>
			)}
		</Sheet>
	);
}
