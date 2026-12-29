import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// The text of a release, made from small patch-note files. Every change the owner can notice
// adds one file, frontend/release-notes/<slug>.md, in the same pull request:
//
//   ---
//   kind: Opgelost
//   ---
//   **Downloads werken in de zijbalk.** Bestanden worden vanzelf opgeslagen.
//   Je agent ziet waar het bestand staat.
//
// `kind` is Nieuw, Beter, Opgelost or Veiliger. The body is one to three short lines in simple
// Dutch: bold what it is, then what it does for the owner. No commit ids, pull request numbers,
// file names or jargon. The release workflow (.github/workflows/windows-installer.yml) collects the
// files added since the previous published release and calls `build` below. Plain functions so the
// tests can prove them; Node 24 runs this file directly, so keep to syntax that only needs its
// types removed (`node frontend/makers/release-notes.ts build <out>`).

export const KINDS = ["Nieuw", "Beter", "Opgelost", "Veiliger"] as const;
export type Kind = (typeof KINDS)[number];

/** The order the groups are shown in. */
export const DISPLAY_ORDER: readonly Kind[] = ["Nieuw", "Beter", "Opgelost", "Veiliger"];
/** When there is not room for everything, the most important changes are kept first. */
export const IMPORTANCE_ORDER: readonly Kind[] = ["Nieuw", "Veiliger", "Beter", "Opgelost"];

/** About this many lines in total, so the text can be read at a glance. The "En nog N" line counts. */
export const MAX_LINES = 6;
export const MAX_LINES_PER_CHANGE = 3;
/** A longer line is cut at a word boundary (and reported). */
export const MAX_LINE_CHARS = 240;
/** What the app accepts: the update window caps release notes here (see src/shared/release-notes.ts). */
export const APP_NOTES_MAX_CHARS = 4000;

export const NOTES_DIR = "frontend/release-notes";
export const FALLBACK_TEXT = "Kleine verbeteringen en reparaties.";

export interface Change {
	/** The file name without the folder, for ordering and messages. */
	name: string;
	kind: Kind;
	/** One entry per line, without the list marker. */
	lines: string[];
}

export type ParsedNote = { ok: true; change: Change; warnings: string[] } | { ok: false; reason: string };

const NOTE_PATH = /^frontend\/release-notes\/([a-z0-9][a-z0-9-]*)\.md$/;

/** True for the path of a patch-note file as `git diff --name-only` prints it. */
export function isNotePath(file: string): boolean {
	return NOTE_PATH.test(file.replaceAll("\\", "/").trim());
}

function kindFrom(value: string): Kind | null {
	const wanted = value.trim().toLowerCase();
	return KINDS.find((kind) => kind.toLowerCase() === wanted) ?? null;
}

function cutAtWord(text: string, max: number): string {
	if (text.length <= max) return text;
	const cut = text.slice(0, max - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * Things a patch note must not contain because the owner cannot read them: commit ids, pull request
 * numbers, file names, web addresses. Returned as messages; the tests fail on them, the release only warns.
 */
export function findJargon(line: string): string[] {
	const found: string[] = [];
	if (/#\d+/.test(line)) found.push("een nummer met # (pull request?)");
	if (/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i.test(line)) found.push("een commit-id");
	if (/\b[\w-]+\.(?:tsx?|jsx?|mjs|go|ps1|sh|ya?ml|json|md|exe|dll)\b/i.test(line)) found.push("een bestandsnaam");
	if (/https?:\/\//i.test(line)) found.push("een webadres");
	return found;
}

/** Reads one patch-note file. A bad file is skipped with a reason; it never stops a release. */
export function parseNote(name: string, content: string): ParsedNote {
	const text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
	if (!match) return { ok: false, reason: "geen kop met 'kind:' bovenaan (--- ... ---)" };
	const kindLine = /^kind:\s*(.+)$/im.exec(match[1]);
	const kind = kindLine ? kindFrom(kindLine[1]) : null;
	if (!kind) return { ok: false, reason: `kind moet ${KINDS.join(", ")} zijn` };
	const warnings: string[] = [];
	const lines = match[2]
		.split("\n")
		.map((line) => line.replace(/^\s*(?:[-*•]\s+)?/, "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim())
		.filter(Boolean);
	if (lines.length === 0) return { ok: false, reason: "geen tekst onder de kop" };
	if (lines.length > MAX_LINES_PER_CHANGE) {
		warnings.push(`${lines.length} regels; alleen de eerste ${MAX_LINES_PER_CHANGE} worden gebruikt`);
	}
	const kept = lines.slice(0, MAX_LINES_PER_CHANGE).map((line) => {
		if (line.length > MAX_LINE_CHARS) {
			warnings.push(`een regel is langer dan ${MAX_LINE_CHARS} tekens en is ingekort`);
			return cutAtWord(line, MAX_LINE_CHARS);
		}
		return line;
	});
	for (const line of kept) for (const jargon of findJargon(line)) warnings.push(`staat ${jargon} in: "${cutAtWord(line, 40)}"`);
	return { ok: true, change: { name, kind, lines: kept }, warnings };
}

export interface BuiltNotes {
	text: string;
	/** How many changes are shown / were found but left out. */
	shown: number;
	omitted: number;
	/** True when there was nothing usable and the standard sentence is used. */
	fallback: boolean;
	/** Messages for the workflow log: skipped files, cut lines. */
	warnings: string[];
}

/**
 * The release text: groups under `### <kind>` in DISPLAY_ORDER, each change as one to three list lines,
 * at most MAX_LINES in total. When there are more, the most important changes are kept (IMPORTANCE_ORDER,
 * then file name) and the last line says how many were left out.
 */
export function buildReleaseNotes(files: Array<{ name: string; content: string }>): BuiltNotes {
	const warnings: string[] = [];
	const changes: Change[] = [];
	for (const file of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
		const parsed = parseNote(file.name, file.content);
		if (!parsed.ok) {
			warnings.push(`${file.name}: overgeslagen: ${parsed.reason}`);
			continue;
		}
		for (const warning of parsed.warnings) warnings.push(`${file.name}: ${warning}`);
		changes.push(parsed.change);
	}
	if (changes.length === 0) {
		warnings.push(
			files.length === 0
				? "geen patch-notes-bestanden gevonden sinds de vorige release; de standaardtekst wordt gebruikt"
				: "geen bruikbare patch-notes-bestanden; de standaardtekst wordt gebruikt",
		);
		return { text: FALLBACK_TEXT, shown: 0, omitted: 0, fallback: true, warnings };
	}

	const ranked = [...changes].sort(
		(a, b) => IMPORTANCE_ORDER.indexOf(a.kind) - IMPORTANCE_ORDER.indexOf(b.kind) || a.name.localeCompare(b.name),
	);
	const total = ranked.reduce((sum, change) => sum + change.lines.length, 0);
	let chosen = ranked;
	if (total > MAX_LINES) {
		// One line stays free for "En nog N kleine verbeteringen"; the first change is always kept.
		const budget = MAX_LINES - 1;
		chosen = [];
		let used = 0;
		for (const change of ranked) {
			if (chosen.length > 0 && used + change.lines.length > budget) break;
			chosen.push(change);
			used += change.lines.length;
		}
	}
	const omitted = changes.length - chosen.length;

	const blocks: string[] = [];
	for (const kind of DISPLAY_ORDER) {
		const lines = chosen
			.filter((change) => change.kind === kind)
			.sort((a, b) => a.name.localeCompare(b.name))
			.flatMap((change) => change.lines.map((line) => `- ${line}`));
		if (lines.length > 0) blocks.push(`### ${kind}\n${lines.join("\n")}`);
	}
	if (omitted > 0) blocks.push(omitted === 1 ? "En nog 1 kleine verbetering" : `En nog ${omitted} kleine verbeteringen`);
	return { text: blocks.join("\n\n"), shown: chosen.length, omitted, fallback: false, warnings };
}

// ---------------------------------------------------------------------------
// Command line for the workflow.
//   build <out>   paths of the added note files on stdin, one per line -> writes the release text to <out>
//                 and prints the problems as GitHub warnings. Never fails because of a note.
// ---------------------------------------------------------------------------
function main(argv: string[]): void {
	const [command, outFile] = argv;
	if (command !== "build" || !outFile) throw new Error("usage: build <out>");
	const paths = readFileSync(0, "utf8").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
	const files: Array<{ name: string; content: string }> = [];
	const problems: string[] = [];
	for (const path of paths) {
		if (!isNotePath(path)) {
			if (path.startsWith(`${NOTES_DIR}/`)) problems.push(`${path}: geen geldige naam (kleine letters, cijfers en streepjes, .md); overgeslagen`);
			continue;
		}
		if (!existsSync(path)) continue;
		files.push({ name: path.slice(NOTES_DIR.length + 1), content: readFileSync(path, "utf8") });
	}
	const built = buildReleaseNotes(files);
	writeFileSync(outFile, `${built.text}\n`);
	// A workflow command is one line; the text of a file never reaches the shell, only this log line.
	for (const message of [...problems, ...built.warnings]) process.stdout.write(`::warning title=Patch notes::${message.replace(/[\r\n%]+/g, " ")}\n`);
	process.stdout.write(`patch notes: ${built.shown} shown, ${built.omitted} left out${built.fallback ? ", standard text" : ""}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		main(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
}
