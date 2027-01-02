import { useMemo } from "react";
import { mailSummaryRows, type MailRows } from "../../renderer/lib/mail-summary-rows";
import { useMailSummaries } from "../lib/mail-summary";

/** De mails van de mailkaart als rijen, zoals de rijen van de ochtendkaart: zolang er geen samenvattingen zijn, is er niets. */
export function useMailRows(enabled: boolean): MailRows {
	const { data } = useMailSummaries(enabled);
	return useMemo(() => mailSummaryRows(data), [data]);
}

/** Eén rij per mail die iets vraagt, betaald wil worden of een datum heeft: de afzender vet, de samenvatting eronder. */
export function MailSummaries({ rows, more }: MailRows) {
	if (rows.length === 0) return null;
	return (
		<div className="pwa-card-d" data-testid="mail-summaries">
			<ul className="pwa-mail-rows">
				{rows.map((mail, index) => (
					<li key={`${mail.receivedAt}:${index}`}>
						<b>{mail.sender}</b>
						<span>{mail.summary}</span>
					</li>
				))}
			</ul>
			{more > 0 ? <p className="pwa-small">en nog {more} andere</p> : null}
			<p className="pwa-small">Samenvatting door Claude gemaakt</p>
		</div>
	);
}
