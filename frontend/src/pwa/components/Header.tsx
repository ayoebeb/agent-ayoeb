import { useState } from "react";
import { useAppSession } from "../lib/session-context";
import { usePcOnline } from "../lib/queries";

/** The top bar: the screen's name, and whether the PC answers. Tapping the status opens the connection sheet. */
export function Header({ title }: { title: string }) {
	const online = usePcOnline();
	const [open, setOpen] = useState(false);
	return (
		<>
			<header className="pwa-header">
				<h1>{title}</h1>
				<button aria-label="Connection" className="pwa-status" data-online={online === undefined ? "unknown" : online} onClick={() => setOpen(true)} type="button">
					<span aria-hidden="true" className="pwa-dot" />
					{online === undefined ? "Checking PC…" : online ? "PC online" : "PC offline"}
				</button>
			</header>
			{open ? <ConnectionSheet online={online} onClose={() => setOpen(false)} /> : null}
		</>
	);
}

function ConnectionSheet({ online, onClose }: { online: boolean | undefined; onClose: () => void }) {
	const { logout } = useAppSession();
	return (
		<div className="pwa-sheet-backdrop" onClick={onClose} role="presentation">
			<div aria-label="Connection" aria-modal="true" className="pwa-sheet" onClick={(event) => event.stopPropagation()} role="dialog">
				<h2>Connection</h2>
				<p className="pwa-muted">
					{online === undefined ? "Checking whether your PC answers." : online ? "Your PC answers." : "Your PC does not answer. Check that Ayo is running on it and that Connect Mobile is on."}
				</p>
				<p className="pwa-mono">{window.location.host}</p>
				<button className="pwa-button pwa-button-danger" onClick={logout} type="button">
					Log out
				</button>
				<button className="pwa-button pwa-button-quiet" onClick={onClose} type="button">
					Close
				</button>
			</div>
		</div>
	);
}
