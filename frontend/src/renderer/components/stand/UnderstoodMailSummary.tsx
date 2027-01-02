import { useTranslation } from "react-i18next";
import { useUnderstoodMail } from "../../hooks/useMail";

/**
 * The assistant's own one-line summaries of the mail on the mail card. They come from
 * the daemon for this computer's owner only and are never part of the Stand card, so
 * an agent reading the Stand cannot see them. They are marked as a summary.
 */
export function UnderstoodMailSummary() {
	const { t } = useTranslation();
	const { data } = useUnderstoodMail(true);
	const lines = (data ?? []).filter((mail) => mail.summary);
	if (lines.length === 0) return null;
	return (
		<div className="flex min-w-0 flex-col gap-1 rounded-md border border-border px-3 py-2" data-testid="understood-mail-summary">
			<p className="text-caption text-muted-foreground">{t("settings.mail.understood.summary")}</p>
			<ul className="flex min-w-0 flex-col gap-1">
				{lines.map((mail, index) => (
					<li className="break-words text-sm text-foreground" key={`${mail.receivedAt}:${index}`}>
						<span className="font-medium">{mail.sender}</span>: {mail.summary}
					</li>
				))}
			</ul>
		</div>
	);
}
