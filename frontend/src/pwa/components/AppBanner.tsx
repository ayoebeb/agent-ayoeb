import { useState } from "react";
import { closeInstallHint, currentHintEnv, shouldShowInstallHint, usePhoneOnline, useUpdateReady } from "../lib/app-notices";

/**
 * One calm line between the screens and the tab bar, never more than one at a time:
 * the phone has no connection, a new version is ready, or how to add the app to the
 * Home Screen. The PC's own state stays in the pill of the header.
 */
export function AppBanner() {
	const phoneOnline = usePhoneOnline();
	const updateReady = useUpdateReady();
	const [hint, setHint] = useState(() => shouldShowInstallHint(currentHintEnv()));
	const [later, setLater] = useState(false);

	if (!phoneOnline) {
		return (
			<p className="pwa-banner" data-kind="offline" role="status">
				<span>No connection on this phone. Ayo reconnects by itself.</span>
			</p>
		);
	}
	if (updateReady && !later) {
		return (
			<div className="pwa-banner" data-kind="update" role="status">
				<span>A new version of Ayo is ready.</span>
				<button className="pwa-banner-button" onClick={() => window.location.reload()} type="button">
					Reload
				</button>
				<button className="pwa-banner-button" onClick={() => setLater(true)} type="button">
					Later
				</button>
			</div>
		);
	}
	if (hint) {
		return (
			<div className="pwa-banner" data-kind="install" role="status">
				<span>To keep Ayo on your Home Screen: tap Share, then Add to Home Screen.</span>
				<button
					className="pwa-banner-button"
					onClick={() => {
						closeInstallHint();
						setHint(false);
					}}
					type="button"
				>
					Got it
				</button>
			</div>
		);
	}
	return null;
}
