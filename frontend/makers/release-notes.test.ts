import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { prepareDesktopReleaseNotes } from "../src/renderer/lib/desktop-release-notes";
import { normalizeReleaseNotes, RELEASE_NOTES_MAX_CHARS as APP_MAX } from "../src/shared/release-notes";
import {
	APP_NOTES_MAX_CHARS,
	buildReleaseNotes,
	FALLBACK_TEXT,
	findJargon,
	isNotePath,
	KINDS,
	MAX_LINES,
	MAX_LINE_CHARS,
	parseNote,
} from "./release-notes";

const note = (kind: string, ...lines: string[]) => `---\nkind: ${kind}\n---\n${lines.join("\n")}\n`;
const file = (name: string, kind: string, ...lines: string[]) => ({ name, content: note(kind, ...lines) });
const textLines = (text: string) => text.split("\n").filter((line) => line.trim() !== "" && !line.startsWith("### "));

/** The release body the way GitHub's releases.atom shows it: Markdown rendered as HTML. */
function asAtomHtml(markdown: string): string {
	return markdown
		.split("\n\n")
		.map((block) => {
			const [first, ...rest] = block.split("\n");
			if (first.startsWith("### ")) {
				const items = rest.map((line) => `<li>${line.slice(2).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")}</li>`);
				return `<h3>${first.slice(4)}</h3>\n<ul>\n${items.join("\n")}\n</ul>`;
			}
			return `<p>${block}</p>`;
		})
		.join("\n");
}

describe("one patch-note file", () => {
	it("reads the kind and one to three lines", () => {
		const parsed = parseNote("a", note("opgelost", "**Dit werkt weer.** Je ziet het meteen.", "- Tweede regel."));
		expect(parsed).toMatchObject({ ok: true, change: { kind: "Opgelost", lines: ["**Dit werkt weer.** Je ziet het meteen.", "Tweede regel."] } });
	});

	it("accepts a Windows line ending and a byte order mark", () => {
		const parsed = parseNote("a", `\uFEFF---\r\nkind: Nieuw\r\n---\r\n**Nieuw ding.** Handig.\r\n`);
		expect(parsed).toMatchObject({ ok: true, change: { kind: "Nieuw", lines: ["**Nieuw ding.** Handig."] } });
	});

	it("skips a file without a header, with an unknown kind or without text, with a reason", () => {
		expect(parseNote("a", "**Alleen tekst.**")).toMatchObject({ ok: false });
		expect(parseNote("a", note("Verbeterd", "x"))).toMatchObject({ ok: false, reason: expect.stringContaining("Nieuw") });
		expect(parseNote("a", "---\nkind: Nieuw\n---\n\n")).toMatchObject({ ok: false });
	});

	it("keeps three lines, cuts a long line and removes tags", () => {
		const long = `**Lang.** ${"woord ".repeat(80)}`;
		const parsed = parseNote("a", note("Beter", "een", "twee", "drie", "vier", long, "<script>x</script>"));
		if (!parsed.ok) throw new Error(parsed.reason);
		expect(parsed.change.lines).toEqual(["een", "twee", "drie"]);
		expect(parsed.warnings.join(" ")).toContain("alleen de eerste 3");
		const cut = parseNote("a", note("Beter", long));
		if (!cut.ok) throw new Error(cut.reason);
		expect(cut.change.lines[0].length).toBeLessThanOrEqual(MAX_LINE_CHARS);
		expect(cut.change.lines[0].endsWith("…")).toBe(true);
		const tags = parseNote("a", note("Beter", "<b>vet</b> <script>x</script>"));
		if (!tags.ok) throw new Error(tags.reason);
		expect(tags.change.lines[0]).not.toMatch(/[<>]/);
	});

	it("only takes note paths with a plain name", () => {
		expect(isNotePath("frontend/release-notes/downloads-in-zijbalk.md")).toBe(true);
		expect(isNotePath("frontend\\release-notes\\a.md")).toBe(true);
		expect(isNotePath("frontend/release-notes/Bad Name.md")).toBe(false);
		expect(isNotePath("frontend/release-notes/sub/a.md")).toBe(false);
		expect(isNotePath("frontend/release-notes/a.txt")).toBe(false);
		expect(isNotePath("docs/a.md")).toBe(false);
	});

	it("finds what the owner cannot read", () => {
		expect(findJargon("Dit is gelukt in #123")).toHaveLength(1);
		expect(findJargon("gebouwd uit 8cc499be4")).toHaveLength(1);
		expect(findJargon("zie main.ts en update.ps1")).toHaveLength(1);
		expect(findJargon("ga naar https://example.com")).toHaveLength(1);
		expect(findJargon("**Downloads werken.** Bestanden worden vanzelf opgeslagen, ook bij 2 projecten.")).toEqual([]);
		expect(findJargon("een gedefinieerde afspraak")).toEqual([]);
	});
});

describe("the release text", () => {
	it("groups by kind in the fixed order, however the files are named", () => {
		const built = buildReleaseNotes([
			file("c-veilig", "Veiliger", "**Veilig.** Dit is veiliger."),
			file("a-opgelost", "Opgelost", "**Opgelost.** Dit werkt weer."),
			file("b-nieuw", "Nieuw", "**Nieuw.** Dit kan nu."),
			file("d-beter", "Beter", "**Beter.** Dit gaat sneller."),
		]);
		expect(built.text).toBe(
			[
				"### Nieuw\n- **Nieuw.** Dit kan nu.",
				"### Beter\n- **Beter.** Dit gaat sneller.",
				"### Opgelost\n- **Opgelost.** Dit werkt weer.",
				"### Veiliger\n- **Veilig.** Dit is veiliger.",
			].join("\n\n"),
		);
		expect(built).toMatchObject({ shown: 4, omitted: 0, fallback: false });
	});

	it("matches the hand-written text of the first release", () => {
		const built = buildReleaseNotes([
			file("downloads", "Nieuw", "**Downloads werken in de zijbalk-browser.** Bestanden worden vanzelf opgeslagen, ook als de zijbalk dicht is.", "**Elk project heeft een eigen map:** Downloads > Ayo > projectnaam.", "**Je agent ziet waar het bestand staat,** of waarom het downloaden mislukte."),
			file("exe", "Veiliger", "**Programma's, zoals .exe-bestanden,** worden pas opgeslagen als jij het goedkeurt."),
		]);
		expect(built.text).toBe(
			"### Nieuw\n- **Downloads werken in de zijbalk-browser.** Bestanden worden vanzelf opgeslagen, ook als de zijbalk dicht is.\n- **Elk project heeft een eigen map:** Downloads > Ayo > projectnaam.\n- **Je agent ziet waar het bestand staat,** of waarom het downloaden mislukte.\n\n### Veiliger\n- **Programma's, zoals .exe-bestanden,** worden pas opgeslagen als jij het goedkeurt.",
		);
	});

	it("stays within about six lines and says how many small improvements were left out", () => {
		const files = [
			file("a", "Opgelost", "**A.** een"),
			file("b", "Opgelost", "**B.** twee"),
			file("c", "Beter", "**C.** drie", "vervolg"),
			file("d", "Nieuw", "**D.** vier", "vervolg", "nog meer"),
			file("e", "Veiliger", "**E.** vijf"),
			file("f", "Opgelost", "**F.** zes"),
		];
		const built = buildReleaseNotes(files);
		expect(textLines(built.text).length).toBeLessThanOrEqual(MAX_LINES);
		// The new thing and the safety fix are kept; the small fixes go.
		expect(built.text).toContain("**D.**");
		expect(built.text).toContain("**E.**");
		expect(built.text).not.toContain("**A.**");
		const rest = built.omitted;
		expect(rest).toBeGreaterThan(0);
		expect(built.text.endsWith(`En nog ${rest} kleine verbeteringen`)).toBe(true);
		expect(built.shown + built.omitted).toBe(files.length);
	});

	it("uses the singular for one left-out change", () => {
		const built = buildReleaseNotes([
			file("a", "Nieuw", "een", "twee", "drie"),
			file("b", "Nieuw", "vier", "vijf"),
			file("c", "Nieuw", "zes", "zeven"),
		]);
		expect(built.omitted).toBe(1);
		expect(built.text.endsWith("En nog 1 kleine verbetering")).toBe(true);
	});

	it("shows everything when it fits", () => {
		const built = buildReleaseNotes([file("a", "Nieuw", "een", "twee", "drie"), file("b", "Beter", "vier", "vijf", "zes")]);
		expect(built.omitted).toBe(0);
		expect(built.text).not.toContain("En nog");
	});

	it("falls back to the standard sentence, with a warning, when nothing usable is found", () => {
		const none = buildReleaseNotes([]);
		expect(none).toMatchObject({ text: FALLBACK_TEXT, fallback: true });
		expect(none.warnings.join(" ")).toContain("geen patch-notes-bestanden");
		const bad = buildReleaseNotes([{ name: "x", content: "geen kop" }]);
		expect(bad.text).toBe(FALLBACK_TEXT);
		expect(bad.warnings.join(" ")).toContain("x: overgeslagen");
	});

	it("skips a bad file but keeps the good ones", () => {
		const built = buildReleaseNotes([{ name: "bad", content: "niets" }, file("good", "Nieuw", "**Goed.** Werkt.")]);
		expect(built.text).toBe("### Nieuw\n- **Goed.** Werkt.");
		expect(built.warnings).toHaveLength(1);
	});

	it("treats the content as text only", () => {
		const evil = file("evil", "Nieuw", "**$(rm -rf /)** `touch x` ${HOME} <img src=x onerror=alert(1)>");
		const built = buildReleaseNotes([evil]);
		expect(built.text).not.toMatch(/[<>]/);
		expect(built.text).toContain("$(rm -rf /)");
	});

	it("is the same for any order of the files", () => {
		const files = [file("a", "Nieuw", "een"), file("b", "Beter", "twee"), file("c", "Nieuw", "drie")];
		expect(buildReleaseNotes([...files].reverse()).text).toBe(buildReleaseNotes(files).text);
	});
});

const here = path.dirname(fileURLToPath(import.meta.url));

describe("the text in the update window", () => {
	const worst = Array.from({ length: 30 }, (_, i) => file(`n${i}`, KINDS[i % 4], `**${"x".repeat(100)}.** ${"y".repeat(130)}`, "b", "c"));
	const samples = {
		small: [file("a", "Nieuw", "**Eén ding.** Het werkt.")],
		full: [
			file("a", "Nieuw", "**Downloads werken.** Bestanden worden opgeslagen.", "Je agent ziet waar het staat."),
			file("b", "Opgelost", "**Update-tekst klopt.** Er staat niet meer iets onwaars."),
			file("c", "Veiliger", "**Programma's** worden pas opgeslagen als jij het goedkeurt."),
		],
		tooMany: worst,
	};

	it.each(Object.entries(samples))("%s: the app shows it as written, as Markdown and as GitHub's HTML", (_name, files) => {
		const built = buildReleaseNotes(files);
		expect(built.text.length).toBeLessThanOrEqual(APP_NOTES_MAX_CHARS);
		const fromMarkdown = prepareDesktopReleaseNotes(normalizeReleaseNotes(built.text) ?? "");
		expect(fromMarkdown).toBe(built.text);
		const fromAtom = prepareDesktopReleaseNotes(normalizeReleaseNotes(asAtomHtml(built.text)) ?? "");
		// The HTML form puts a blank line between a heading and its list; the lines themselves are the same.
		expect(fromAtom.replace(/\n{2,}/g, "\n")).toBe(built.text.replace(/\n{2,}/g, "\n"));
		expect(fromAtom).not.toMatch(/<|&[a-z]+;/);
	});

	it("is far below what the app can show", () => {
		expect(APP_NOTES_MAX_CHARS).toBe(APP_MAX);
		expect(buildReleaseNotes(samples.tooMany).text.length).toBeLessThan(APP_MAX / 4);
	});

	it("has only h3, lists and bold (what the app renders)", () => {
		const text = buildReleaseNotes(samples.full).text;
		for (const line of text.split("\n")) {
			expect(line === "" || /^### \S/.test(line) || /^- \S/.test(line) || /^En nog /.test(line)).toBe(true);
		}
	});
});

describe("the command line", () => {
	it("writes the text to a file, prints problems as warnings and exits 0 for bad input", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "release-notes-"));
		try {
			const out = path.join(dir, "notes.md");
			const script = path.resolve(here, "release-notes.ts");
			// A path that does not exist (a deleted file) and a name that is not a note are ignored or reported.
			const stdout = execFileSync(process.execPath, ["--experimental-strip-types", script, "build", out], {
				input: "frontend/release-notes/does-not-exist.md\nfrontend/release-notes/Bad Name.md\nREADME.md\n",
				encoding: "utf8",
				cwd: path.resolve(here, "..", ".."),
			});
			expect(readFileSync(out, "utf8")).toBe(`${FALLBACK_TEXT}\n`);
			expect(stdout).toContain("::warning title=Patch notes::");
			expect(stdout).toContain("standard text");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the patch notes in this repository", () => {
	const dir = path.resolve(here, "..", "release-notes");
	const names = readdirSync(dir).filter((name) => name.endsWith(".md"));

	it("has valid names", () => {
		for (const name of names) expect(isNotePath(`frontend/release-notes/${name}`), name).toBe(true);
	});

	it.each(names)("%s is a valid note without jargon", (name) => {
		const parsed = parseNote(name, readFileSync(path.join(dir, name), "utf8"));
		if (!parsed.ok) throw new Error(`${name}: ${parsed.reason}`);
		expect(parsed.warnings, name).toEqual([]);
	});
});
