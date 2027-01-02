import { useMailSummaries } from "../lib/mail-summary";

/** De korte samenvattingen van je mail op de mailkaart, duidelijk als samenvatting gemarkeerd. */
export function MailSummaries() {
	const { data } = useMailSummaries(true);
	const lines = (data ?? []).filter((mail) => mail.summary);
	if (lines.length === 0) return null;
	return (
		<div className="pwa-card-d" data-testid="mail-summaries">
			<p className="pwa-small">Samenvatting van de mail, door Claude gemaakt</p>
			<ul>
				{lines.map((mail, index) => (
					<li key={`${mail.receivedAt}:${index}`}>
						<b>{mail.sender}</b>: {mail.summary}
					</li>
				))}
			</ul>
		</div>
	);
}
