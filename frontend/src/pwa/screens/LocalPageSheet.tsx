import { Sheet } from "../components/Sheet";

/**
 * Je pc deelde een pagina van localhost, maar het tabblad dat je tik opende kon niet worden gebruikt.
 * De knop is een gewone link, dus deze tik mag wel een tabblad openen.
 */
export function LocalPageSheet({ url, onClose }: { url: string; onClose: () => void }) {
	return (
		<Sheet label="Pagina klaar" onClose={onClose}>
			{(close) => (
				<>
					<h2>Pagina klaar</h2>
					<p className="pwa-mono">{new URL(url).host}</p>
					<div className="pwa-ops">
						<a className="pwa-bt" data-p href={url} onClick={close} rel="noopener noreferrer" target="_blank">
							Open de pagina
						</a>
						<button className="pwa-bt" onClick={close} type="button">
							Sluiten
						</button>
					</div>
				</>
			)}
		</Sheet>
	);
}
