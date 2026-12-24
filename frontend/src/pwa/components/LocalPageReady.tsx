import { Sheet } from "./Sheet";

/**
 * Shown when the PC shared a localhost page but the tab opened by the tap could
 * not be used. The button is a plain link, so tapping it is allowed to open a tab.
 */
export function LocalPageReady({ url, onClose }: { url: string; onClose: () => void }) {
	return (
		<Sheet history label="Page ready" onClose={onClose}>
			{(close) => (
				<>
					<div aria-hidden="true" className="pwa-grab" data-grab />
					<h2>Page ready</h2>
					<p className="pwa-mono">{new URL(url).host}</p>
					<a className="pwa-button pwa-button-primary" href={url} onClick={close} rel="noopener noreferrer" target="_blank">
						Open page
					</a>
					<button className="pwa-button pwa-button-quiet" onClick={close} type="button">
						Close
					</button>
				</>
			)}
		</Sheet>
	);
}
