import { NotificationsRow } from "../components/NotificationsRow";
import { Sheet } from "../components/Sheet";

/** Meldingen op deze telefoon: de schakelaar, een proefmelding en de stille uren. Te vinden bij Projecten. */
export function MeldingenSheet({ onClose }: { onClose: () => void }) {
	return (
		<Sheet label="Meldingen" onClose={onClose}>
			{(close) => (
				<>
					<h2>Meldingen</h2>
					<NotificationsRow />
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
