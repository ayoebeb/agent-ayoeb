import type { UnderstoodMail } from "../hooks/useMail";

/** Het aantal mails dat de kaart laat zien; de rest wordt "en nog N andere". */
export const MAX_MAIL_ROWS = 5;

/** Alleen mails die iets van je vragen, betaald willen worden of een datum hebben. */
const SHOWN_CATEGORIES = new Set<string>(["ask", "pay", "date"]);

export type MailRows = { rows: UnderstoodMail[]; more: number };

/**
 * The rows of the mail card: one per mail that asks something, has to be paid or has a date,
 * with the summary the assistant made. Mails that are only information or a delivery are
 * left out, and so are mails without a summary. The same on the desktop and the phone.
 */
export function mailSummaryRows(mails: UnderstoodMail[] | undefined): MailRows {
	const all = (mails ?? []).filter((mail) => mail.summary && SHOWN_CATEGORIES.has(mail.category));
	return { rows: all.slice(0, MAX_MAIL_ROWS), more: Math.max(0, all.length - MAX_MAIL_ROWS) };
}
