import { useState } from "react";
import { answerInvite, inviteAnswered, usePush } from "../lib/use-push";

/**
 * One quiet question on Voor jou, asked once: "Zal ik het melden als er iets op
 * je wacht?". Either answer hides it for good. It shows only where the switch
 * could really be turned on (not when blocked, impossible or not yet on the Home
 * Screen). "Zet aan" asks for permission straight from that tap.
 */
export function NotifyInvite() {
	const { state, busy, enable } = usePush();
	const [answered, setAnswered] = useState(() => inviteAnswered());
	if (answered || state !== "off") return null;
	const answer = (yes: boolean) => {
		answerInvite(yes ? "yes" : "no");
		setAnswered(true);
	};
	return (
		<section aria-label="Meldingen aanzetten" className="pwa-invite">
			<p>Zal ik het melden als er iets op je wacht?</p>
			<div className="pwa-invite-b">
				<button
					className="pwa-bt"
					data-p
					disabled={busy}
					// enable() asks for permission first thing, so it is called here in the tap itself.
					onClick={() => {
						void enable();
						answer(true);
					}}
					type="button"
				>
					Zet aan
				</button>
				<button className="pwa-bt" onClick={() => answer(false)} type="button">
					Niet nu
				</button>
			</div>
		</section>
	);
}
