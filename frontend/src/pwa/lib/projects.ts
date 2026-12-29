// De kleur en letter van een project: altijd dezelfde, uit zijn id. Geen id's op het scherm, alleen een herkenbaar blokje.

const COLORS = ["#ff9d5c", "#8fd99a", "#5ab6f8", "#e3b7f5", "#f2d16b", "#7fdcd3", "#f59ab5", "#b9c2ff"] as const;

export function projectColor(key: string): string {
	let hash = 0;
	for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return COLORS[hash % COLORS.length]!;
}

export function projectLetter(name: string): string {
	return (name.trim().match(/\p{L}|\p{N}/u)?.[0] ?? "?").toLocaleUpperCase("nl-NL");
}
