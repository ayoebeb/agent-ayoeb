import { useState } from "react";
import { NotificationsRow } from "../components/NotificationsRow";
import { Sheet } from "../components/Sheet";
import { usePhoneOnline } from "../lib/app-notices";
import { usePcOnline } from "../lib/queries";
import { collectScreenDetails, type Detail } from "../lib/screen-details";
import { useAppSession } from "../lib/session-context";
import { forgetPush } from "../lib/web-push";

/** Hoe het met de verbinding gaat, met uitloggen en (voor als iets er raar uitziet) de schermgegevens van deze telefoon. */
export function ConnectionSheet({ onClose }: { onClose: () => void }) {
	const { api, logout } = useAppSession();
	const phoneOnline = usePhoneOnline();
	const pc = usePcOnline();
	const online = phoneOnline ? pc : false;
	const [details, setDetails] = useState<Detail[]>();
	return (
		<Sheet label="Verbinding" onClose={onClose}>
			{(close) => (
				<>
					<h2>Verbinding</h2>
					<p className="pwa-card-d">
						{!phoneOnline
							? "Deze telefoon heeft geen verbinding. Ayo maakt zelf weer contact."
							: online === undefined
								? "Even kijken of je pc antwoordt."
								: online
									? "Je pc antwoordt."
									: "Je pc antwoordt niet. Kijk of Ayo aan staat en of Verbinden met je telefoon aan staat."}
					</p>
					<p className="pwa-mono" style={{ marginTop: 8 }}>{window.location.host}</p>
						<NotificationsRow />
					<div className="pwa-ops">
						<button aria-expanded={details !== undefined} className="pwa-bt" onClick={() => setDetails(details ? undefined : collectScreenDetails())} type="button">
							Schermgegevens
						</button>
					</div>
					{details ? (
						<dl aria-label="Schermgegevens" className="pwa-details">
							{details.map((detail) => (
								<div key={detail.label}>
									<dt>{detail.label}</dt>
									<dd>{detail.value}</dd>
								</div>
							))}
						</dl>
					) : null}
					<div className="pwa-ops">
						<button className="pwa-bt" data-r onClick={() => void forgetPush(api).finally(logout)} type="button">
							Uitloggen
						</button>
						<button className="pwa-bt" onClick={close} type="button">
							Sluiten
						</button>
					</div>
				</>
			)}
		</Sheet>
	);
}
