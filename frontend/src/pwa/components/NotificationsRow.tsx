import { usePush } from "../lib/use-push";
import { pushNote } from "../lib/web-push";

/** Meldingen: één schakelaar, een proefmelding en de stille uren. Vraagt pas om toestemming als je op de schakelaar tikt. */
export function NotificationsRow() {
	const { state, busy, quiet, enable, disable, test, changeQuiet } = usePush();
	if (!state) return null;
	const switchable = state === "on" || state === "off";
	return (
		<div className="pwa-notif">
			<div className="pwa-notif-h">
				<p className="pwa-card-d">{pushNote(state)}</p>
				<button
					aria-checked={state === "on"}
					aria-label="Meldingen"
					className="pwa-notif-sw"
					disabled={busy || !switchable}
					onClick={() => void (state === "on" ? disable() : enable())}
					role="switch"
					type="button"
				>
					<span className="pwa-sw" />
				</button>
			</div>
			{state === "on" ? (
				<>
					<div className="pwa-ops">
						<button className="pwa-bt" disabled={busy} onClick={() => void test()} type="button">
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
		</div>
	);
}
