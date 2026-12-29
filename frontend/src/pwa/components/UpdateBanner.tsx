import { useAppNotice } from "../lib/app-notices";

/** Een nieuwe versie van de app staat klaar. Er wordt niets vanzelf herladen: jij kiest het moment. */
export function UpdateBanner() {
	const notice = useAppNotice();
	if (notice?.kind !== "update") return null;
	return (
		<div className="pwa-banner" role="status">
			<span>Er is een nieuwe versie van Ayo.</span>
			<button onClick={notice.reload} type="button">
				Vernieuw
			</button>
			<button onClick={notice.later} type="button">
				Later
			</button>
		</div>
	);
}
