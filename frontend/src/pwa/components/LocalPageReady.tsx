/**
 * Shown when the PC shared a localhost page but the tab opened by the tap could
 * not be used. The button is a plain link, so tapping it is allowed to open a tab.
 */
export function LocalPageReady({ url, onClose }: { url: string; onClose: () => void }) {
	return (
		<div className="pwa-sheet-backdrop" onClick={onClose} role="presentation">
			<div aria-label="Page ready" aria-modal="true" className="pwa-sheet" onClick={(event) => event.stopPropagation()} role="dialog">
				<div aria-hidden="true" className="pwa-grab" />
				<h2>Page ready</h2>
				<p className="pwa-mono">{new URL(url).host}</p>
				<a className="pwa-button pwa-button-primary" href={url} onClick={onClose} rel="noopener noreferrer" target="_blank">
					Open page
				</a>
				<button className="pwa-button pwa-button-quiet" onClick={onClose} type="button">
					Close
				</button>
			</div>
		</div>
	);
}
