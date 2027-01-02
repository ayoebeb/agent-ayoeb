import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useUnderstoodMail } from "../../hooks/useMail";
import { mailSummaryRows, type MailRows } from "../../lib/mail-summary-rows";

/**
 * The mail rows of the mail card (desktop): see `mailSummaryRows`. They come from the daemon
 * for this computer's owner only and are never part of the Stand card, so an agent reading
 * the Stand cannot see them. They are marked as a summary.
 */
export function useMailRows(enabled: boolean): MailRows {
	const { data } = useUnderstoodMail(enabled);
	return useMemo(() => mailSummaryRows(data), [data]);
}

export function UnderstoodMailSummary({ rows, more }: MailRows) {
	const { t } = useTranslation();
	if (rows.length === 0) return null;
	return (
		<div className="flex min-w-0 flex-col gap-1.5" data-testid="understood-mail-summary">
			<ul className="flex min-w-0 flex-col gap-2">
				{rows.map((mail, index) => (
					<li className="flex min-w-0 flex-col break-words text-sm" key={`${mail.receivedAt}:${index}`}>
						<span className="font-semibold text-foreground">{mail.sender}</span>
						<span className="text-muted-foreground">{mail.summary}</span>
					</li>
				))}
			</ul>
			{more > 0 ? <p className="text-caption text-muted-foreground">{t("settings.mail.understood.more", { count: more })}</p> : null}
			<p className="text-caption text-muted-foreground">{t("settings.mail.understood.summary")}</p>
		</div>
	);
}
