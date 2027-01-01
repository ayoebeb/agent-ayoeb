import { useCallback, useEffect, useState } from "react";
import { describeError } from "../lib/api";
import { useAppSession } from "../lib/session-context";
import { showToast } from "../lib/toast";
import {
	disablePush,
	enablePush,
	normalizeQuiet,
	pushNote,
	readPushState,
	readQuiet,
	saveQuiet,
	sendTestPush,
	syncPush,
	testOutcomeNote,
	type PushState,
	type QuietHours,
} from "../lib/web-push";

/** Meldingen: één schakelaar, een proefmelding en de stille uren. Vraagt pas om toestemming als je op de schakelaar tikt. */
export function NotificationsRow() {
	const { api } = useAppSession();
	const [state, setState] = useState<PushState>();
	const [busy, setBusy] = useState(false);
	const [quiet, setQuiet] = useState<QuietHours>(() => readQuiet());

	useEffect(() => {
		let alive = true;
		void readPushState().then((next) => alive && setState(next));
		return () => {
			alive = false;
		};
	}, []);

	const toggle = useCallback(() => {
		if (busy || (state !== "on" && state !== "off")) return;
		setBusy(true);
		// enablePush asks for permission first thing, so it is called right here in the tap.
		const work = state === "on" ? disablePush(api) : enablePush(api, quiet);
		work
			.catch((error: unknown) => showToast(describeError(error), { tone: "error" }))
			.finally(() => {
				void readPushState().then((next) => {
					setState(next);
					setBusy(false);
				});
			});
	}, [api, busy, quiet, state]);

	const test = useCallback(() => {
		setBusy(true);
		sendTestPush(api)
			.then((outcome) => {
				showToast(testOutcomeNote(outcome));
				if (outcome === "gone") void readPushState().then(setState);
			})
			.catch((error: unknown) => showToast(describeError(error), { tone: "error" }))
			.finally(() => setBusy(false));
	}, [api]);

	const changeQuiet = (next: QuietHours) => {
		setQuiet(next);
		// Both times, or neither: half of a range stays on the screen but is not saved or sent.
		if ((next.from === "") !== (next.to === "")) return;
		const usable = normalizeQuiet(next);
		saveQuiet(usable);
		void syncPush(api, usable).catch((error: unknown) => showToast(describeError(error), { tone: "error" }));
	};

	if (!state) return null;
	const switchable = state === "on" || state === "off";
	return (
		<section aria-label="Meldingen" className="pwa-notif">
			<div className="pwa-notif-h">
				<div>
					<h3>Meldingen</h3>
					<p className="pwa-card-d">{pushNote(state)}</p>
				</div>
				<button aria-checked={state === "on"} aria-label="Meldingen" className="pwa-notif-sw" disabled={busy || !switchable} onClick={toggle} role="switch" type="button">
					<span className="pwa-sw" />
				</button>
			</div>
			{state === "on" ? (
				<>
					<div className="pwa-ops">
						<button className="pwa-bt" disabled={busy} onClick={test} type="button">
							Stuur een proefmelding
						</button>
					</div>
					<fieldset className="pwa-quiet">
						<legend>Stille uren</legend>
						<label>
							Van
							<input onChange={(event) => changeQuiet({ ...quiet, from: event.target.value })} type="time" value={quiet.from} />
						</label>
						<label>
							Tot
							<input onChange={(event) => changeQuiet({ ...quiet, to: event.target.value })} type="time" value={quiet.to} />
						</label>
						<p className="pwa-card-d">In deze uren blijft je telefoon stil. Daarna krijg je één samenvatting. Laat de tijden leeg voor geen stille uren.</p>
					</fieldset>
				</>
			) : null}
		</section>
	);
}
