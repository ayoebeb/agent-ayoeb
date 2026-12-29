import { useAppNotice } from "../lib/app-notices";

/** One calm line between the screens and the tab bar. What to say comes from `useAppNotice`; this only draws it. */
export function AppBanner() {
	const notice = useAppNotice();
	if (!notice) return null;
	if (notice.kind === "offline") {
		return (
			<p className="pwa-banner" data-kind="offline" role="status">
				<span>No connection on this phone. Ayo reconnects by itself.</span>
			</p>
		);
	}
	return (
		<div className="pwa-banner" data-kind="update" role="status">
			<span>A new version of Ayo is ready.</span>
			<button className="pwa-banner-button" onClick={notice.reload} type="button">
				Reload
			</button>
			<button className="pwa-banner-button" onClick={notice.later} type="button">
				Later
			</button>
		</div>
	);
}
