import { useState } from "react";
import { collectScreenDetails, type Detail } from "../lib/screen-details";
import { usePhoneOnline } from "../lib/app-notices";
import { usePcOnline } from "../lib/queries";
import { Sheet } from "./Sheet";
import { useAppSession } from "../lib/session-context";

/** The large title of a tab, and a quiet pill that says whether the PC answers. Tapping the pill opens the connection sheet. */
export function Header({ title, sub }: { title: string; sub?: string }) {
	const phoneOnline = usePhoneOnline();
	const pcOnline = usePcOnline();
	// A phone with no connection cannot know the PC answers, whatever the last answer was.
	const online = phoneOnline ? pcOnline : false;
	const [open, setOpen] = useState(false);
	return (
		<>
			<header className="pwa-header">
				<div className="pwa-header-row">
					<h1>{title}</h1>
					<button aria-label="Connection" className="pwa-status" data-online={online === undefined ? "unknown" : online} onClick={() => setOpen(true)} type="button">
						<span aria-hidden="true" className="pwa-dot" />
						{!phoneOnline ? "No connection" : online === undefined ? "Checking PC…" : online ? "PC online" : "PC offline"}
					</button>
				</div>
				{sub ? <p className="pwa-header-sub">{sub}</p> : null}
			</header>
			{open ? <ConnectionSheet online={online} onClose={() => setOpen(false)} phoneOnline={phoneOnline} /> : null}
		</>
	);
}

function ConnectionSheet({ online, phoneOnline, onClose }: { online: boolean | undefined; phoneOnline: boolean; onClose: () => void }) {
	const { logout } = useAppSession();
	return (
		<Sheet history label="Connection" onClose={onClose}>
			{(close) => (
				<>
					<div aria-hidden="true" className="pwa-grab" data-grab />
					<h2>Connection</h2>
					<p className="pwa-muted">
						{!phoneOnline ? "This phone has no connection. Ayo reconnects by itself." : online === undefined ? "Checking whether your PC answers." : online ? "Your PC answers." : "Your PC does not answer. Check that Ayo is running on it and that Connect Mobile is on."}
					</p>
					<p className="pwa-mono">{window.location.host}</p>
					<ScreenDetails />
					<button className="pwa-button pwa-button-danger" onClick={logout} type="button">
						Log out
					</button>
					<button className="pwa-button pwa-button-quiet" onClick={close} type="button">
						Close
					</button>
				</>
			)}
		</Sheet>
	);
}

/** One quiet row that shows what this phone reports about its screen: one screenshot of it settles a layout question. */
function ScreenDetails() {
	const [details, setDetails] = useState<Detail[]>();
	return (
		<>
			<button aria-expanded={details !== undefined} className="pwa-button pwa-button-quiet" onClick={() => setDetails(details ? undefined : collectScreenDetails())} type="button">
				Screen details
			</button>
			{details ? (
				<dl aria-label="Screen details" className="pwa-details">
					{details.map((detail) => (
						<div key={detail.label}>
							<dt>{detail.label}</dt>
							<dd>{detail.value}</dd>
						</div>
					))}
				</dl>
			) : null}
		</>
	);
}
