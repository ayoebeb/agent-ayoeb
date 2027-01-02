import { useState } from "react";
import { Sheet } from "../components/Sheet";
import { Skeleton } from "../components/Skeleton";
import { describeError } from "../lib/api";
import { usageLine, useAssistant, useAssistantActions } from "../lib/assistant";
import { NOT_REACHABLE, useReach } from "../lib/reach";
import { showToast } from "../lib/toast";
import { holdSend } from "../lib/undo-send";

/** Zo lang een regel in de melding "Vergeten: …" past. */
const SHORT = 40;

/**
 * "Over je assistent": aan of uit als schakelaar, wat hij onthoudt (lees het, vergeet één regel met Ongedaan maken,
 * of alles na een bevestiging), wat hij vandaag gebruikte in één regel, en dat model en map op je pc staan.
 */
export function AssistentSheet({ onClose }: { onClose: () => void }) {
	const assistant = useAssistant();
	const actions = useAssistantActions();
	const { online } = useReach();
	const [sure, setSure] = useState(false);
	// Een regel die je vergeet verdwijnt meteen; pas na vijf seconden gaat het naar je pc, zodat je het kunt terugdraaien.
	const [going, setGoing] = useState<ReadonlySet<string>>(new Set());
	const state = assistant.data;
	const failed = (failure: unknown) => showToast(describeError(failure), { tone: "error" });
	const stop = (id: string) =>
		setGoing((current) => {
			const next = new Set(current);
			next.delete(id);
			return next;
		});

	function guard(run: () => void) {
		if (!online) {
			showToast(NOT_REACHABLE, { tone: "error" });
			return;
		}
		run();
	}

	function forget(id: string, text: string) {
		if (!online) {
			showToast(NOT_REACHABLE, { tone: "error" });
			return;
		}
		setGoing((current) => new Set(current).add(id));
		const short = text.length > SHORT ? `${text.slice(0, SHORT).trimEnd()}…` : text;
		holdSend({
			key: `assistant-note:${id}`,
			label: short,
			message: `Vergeten: ${short}`,
			spoken: `Vergeten: ${text}`,
			send: () => actions.forget.mutateAsync(id),
			onUndo: () => stop(id),
			onFail: () => {
				stop(id);
				showToast("Vergeten is niet gelukt. De regel staat er weer.", { tone: "error" });
			},
		});
	}

	const notes = (state?.notes ?? []).filter((note) => !going.has(note.id));

	return (
		<Sheet label="Over je assistent" onClose={onClose}>
			{(close) => (
				<>
					<h2>Over je assistent</h2>
					{assistant.isPending ? <Skeleton /> : null}
					{state ? (
						<>
							<div className="pwa-notif-h">
								<div>
									<b>Je assistent</b>
									<p className="pwa-card-d">{state.enabled ? "Staat aan" : "Staat uit"}</p>
								</div>
								<button
									aria-checked={state.enabled}
									aria-label="Assistent aan"
									className="pwa-notif-sw"
									disabled={actions.turn.isPending}
									onClick={() => guard(() => actions.turn.mutate(!state.enabled, { onError: failed }))}
									role="switch"
									type="button"
								>
									<span className="pwa-sw" />
								</button>
							</div>

							<h3 className="pwa-sh-h">Dit onthoudt hij</h3>
							{notes.length === 0 ? <p className="pwa-card-d">Nog niets onthouden.</p> : null}
							{notes.length > 0 ? (
								<div className="pwa-gr pwa-notes">
									{notes.map((note) => (
										<div className="pwa-li" data-plain key={note.id}>
											<span className="pwa-li-x">{note.text}</span>
											<button aria-label={`Vergeet: ${note.text}`} className="pwa-more" onClick={() => forget(note.id, note.text)} type="button">
												Vergeet
											</button>
										</div>
									))}
								</div>
							) : null}
							{notes.length > 1 && !sure ? (
								<div className="pwa-ops">
									<button className="pwa-bt" disabled={actions.forgetAll.isPending} onClick={() => setSure(true)} type="button">
										Vergeet alles
									</button>
								</div>
							) : null}
							{sure ? (
								<div className="pwa-sure" role="group" aria-label="Alles vergeten?">
									<p>Alles vergeten? Dit kun je niet terugdraaien.</p>
									<div className="pwa-ops">
										<button
											className="pwa-bt"
											data-r
											disabled={actions.forgetAll.isPending}
											onClick={() =>
												guard(() => {
													setSure(false);
													actions.forgetAll.mutate(undefined, { onError: failed });
												})
											}
											type="button"
										>
											Ja, vergeet alles
										</button>
										<button className="pwa-bt" onClick={() => setSure(false)} type="button">
											Nee, laat staan
										</button>
									</div>
								</div>
							) : null}

							<h3 className="pwa-sh-h">Vandaag</h3>
							<p className="pwa-card-d">{usageLine(state)}</p>
							{state.use.nearLimit ? <p className="pwa-card-d">Je abonnement zit bijna aan de grens. Alleen wat dringend is gaat door.</p> : null}
							<p className="pwa-card-d pwa-sh-foot">Het model en de map met notities stel je in op je pc, in Ayo.</p>
						</>
					) : null}
					<div className="pwa-ops">
						<button className="pwa-bt" onClick={close} type="button">
							Sluiten
						</button>
					</div>
				</>
			)}
		</Sheet>
	);
}
