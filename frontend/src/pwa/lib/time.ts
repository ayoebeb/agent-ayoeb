/** "nu", "5 min", "3 u", "2 d": hoe lang geleden, voor een regel in een lijst. */
export function ago(iso: string | undefined, now: number): string {
	if (!iso) return "";
	const then = Date.parse(iso);
	if (Number.isNaN(then)) return "";
	const seconds = Math.max(0, Math.floor((now - then) / 1000));
	if (seconds < 45) return "nu";
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${Math.max(1, minutes)} min`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours} u`;
	return `${Math.floor(hours / 24)} d`;
}

/** Hoe lang iets al loopt, voor "Loopt nu": "net gestart" of "12 min". */
export function running(iso: string | undefined, now: number): string {
	const text = ago(iso, now);
	return text === "nu" || text === "" ? "net gestart" : text;
}

/** De tijd van een moment, zoals de telefoon hem schrijft ("9:38"). */
export function clock(at: number | undefined): string {
	if (!at) return "";
	return new Intl.DateTimeFormat("nl-NL", { hour: "numeric", minute: "2-digit" }).format(new Date(at));
}

/** "12 jan" voor een dag als "2027-01-12"; leeg als er geen dag is. */
export function dayText(day: string | undefined): string {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day ?? "");
	if (!match) return "";
	return new Intl.DateTimeFormat("nl-NL", { day: "numeric", month: "short" }).format(new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).replace(".", "");
}

/** Een datum en tijd in een rij van een bericht ("Vandaag", "Gisteren", "12 jan"). */
export function dayLabel(iso: string, now: number): string {
	const then = new Date(iso);
	if (Number.isNaN(then.getTime())) return "";
	const today = new Date(now);
	const start = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const days = Math.round((start(today) - start(then)) / 86_400_000);
	if (days <= 0) return "Vandaag";
	if (days === 1) return "Gisteren";
	return new Intl.DateTimeFormat("nl-NL", { day: "numeric", month: "long" }).format(then);
}
