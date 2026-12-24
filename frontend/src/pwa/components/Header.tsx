import { useState } from "react";
import { usePcOnline } from "../lib/queries";
import { Sheet } from "./Sheet";
import { useAppSession } from "../lib/session-context";

/** The large title of a tab, and a quiet pill that says whether the PC answers. Tapping the pill opens the connection sheet. */
export function Header({ title, sub }: { title: string; sub?: string }) {
	const online = usePcOnline();
	const [open, setOpen] = useState(false);
	return (
		<>
			<header className="pwa-header">
				<div className="pwa-header-row">
					<h1>{title}</h1>
					<button aria-label="Connection" className="pwa-status" data-online={online === undefined ? "unknown" : online} onClick={() => setOpen(true)} type="button">
						<span aria-hidden="true" className="pwa-dot" />
						{online === undefined ? "Checking PC…" : online ? "PC online" : "PC offline"}
					</button>
				</div>
				{sub ? <p className="pwa-header-sub">{sub}</p> : null}
			</header>
			{open ? <ConnectionSheet online={online} onClose={() => setOpen(false)} /> : null}
		</>
	);
}

function ConnectionSheet({ online, onClose }: { online: boolean | undefined; onClose: () => void }) {
	const { logout } = useAppSession();
	return (
		<Sheet history label="Connection" onClose={onClose}>
			{(close) => (
				<>
					<div aria-hidden="true" className="pwa-grab" data-grab />
					<h2>Connection</h2>
					<p className="pwa-muted">
						{online === undefined ? "Checking whether your PC answers." : online ? "Your PC answers." : "Your PC does not answer. Check that Ayo is running on it and that Connect Mobile is on."}
					</p>
					<p className="pwa-mono">{window.location.host}</p>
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
