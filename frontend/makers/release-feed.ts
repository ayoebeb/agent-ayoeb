import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Rules for the Windows installer release that .github/workflows/windows-installer.yml
// makes after a merge to main. Kept as plain functions so tests can prove them; the
// workflow calls them through the small command line at the bottom of this file
// (`node frontend/makers/release-feed.ts <command>`, Node 24 runs TypeScript directly,
// so keep to syntax that only needs its types removed).

/** The last build of the previous maker that is installed on the owner's PC. Ours must beat it. */
export const OLDEST_INSTALLED_VERSION = "0.15.3";
/** The first number Ayo releases use: above everything the previous maker shipped. */
export const VERSION_FLOOR = "0.16.0";
/** How many releases stay available to go back to; older ones are removed. */
export const KEEP_RELEASES = 5;

export type Version = [number, number, number];

/** Strict `X.Y.Z` or `vX.Y.Z`; anything else (a prerelease, a name) is not one of our releases. */
export function parseVersion(text: string): Version | null {
	const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(text.trim());
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareVersions(a: Version, b: Version): number {
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
	}
	return 0;
}

const format = (v: Version): string => v.join(".");

/**
 * The next release number: one patch above the highest existing release tag, never
 * below the floor, so numbers only go up and always beat the installed 0.15.3.
 */
export function nextVersion(existingTags: string[], floor: string = VERSION_FLOOR): string {
	const floorVersion = parseVersion(floor);
	const installed = parseVersion(OLDEST_INSTALLED_VERSION);
	if (!floorVersion || !installed) throw new Error("invalid version floor");
	let highest: Version | null = null;
	for (const tag of existingTags) {
		const parsed = parseVersion(tag);
		if (parsed && (highest === null || compareVersions(parsed, highest) > 0)) highest = parsed;
	}
	let next: Version = highest ? [highest[0], highest[1], highest[2] + 1] : floorVersion;
	if (compareVersions(next, floorVersion) < 0) next = floorVersion;
	if (compareVersions(next, installed) <= 0) throw new Error(`${format(next)} would not beat ${OLDEST_INSTALLED_VERSION}`);
	return format(next);
}

// Top-level folders whose files are part of the app. Everything else (docs, CI files,
// scripts, experiments, test fixtures at the root, agent notes) never needs a release.
const APP_ROOTS = ["frontend/", "backend/", "packages/", "contracts/", "assets/", "integrations/", "pricing/", "translations/"];
const APP_ROOT_FILES = ["package.json", "package-lock.json", "go.work", "go.work.sum"];

/** True when a changed file can change what the installed app does. Docs and tests cannot. */
export function isAppFile(file: string): boolean {
	const p = file.replaceAll("\\", "/").replace(/^\.\//, "");
	if (!APP_ROOT_FILES.includes(p) && !APP_ROOTS.some((root) => p.startsWith(root))) return false;
	if (/\.(md|mdx)$/i.test(p)) return false;
	if (/\.(test|spec)\.(ts|tsx|mts|js|mjs)$/.test(p) || /_test\.go$/.test(p)) return false;
	if (/\.stories\.(ts|tsx)$/.test(p)) return false;
	if (/(^|\/)(__tests__|__snapshots__|testdata|e2e|fixtures)\//.test(p)) return false;
	return true;
}

export function appChanged(files: string[]): boolean {
	return files.some((file) => isAppFile(file));
}

/** Release tags worth keeping a count of: only ours (`vX.Y.Z`); other tags are never touched. */
export function releasesToPrune(tags: string[], keep: number = KEEP_RELEASES): string[] {
	if (!Number.isInteger(keep) || keep < 1) throw new Error("keep at least one release");
	const ours = tags
		.map((tag) => ({ tag, version: parseVersion(tag) }))
		.filter((entry): entry is { tag: string; version: Version } => entry.version !== null && entry.tag.startsWith("v"))
		.sort((a, b) => compareVersions(b.version, a.version));
	return ours.slice(keep).map((entry) => entry.tag);
}

export function sha512Base64(data: Uint8Array): string {
	return createHash("sha512").update(data).digest("base64");
}

/**
 * The update file the installed app reads (`latest.yml`). Same shape electron-builder
 * writes: electron-updater finds the newest version, the installer's name, its size
 * and the sha512 it verifies the download against.
 */
export function buildLatestYml(input: {
	version: string;
	fileName: string;
	sha512: string;
	size: number;
	releaseDate: string;
}): string {
	if (!parseVersion(input.version)) throw new Error(`not a release version: ${input.version}`);
	if (/[\s'"\\]/.test(input.fileName)) throw new Error("installer file name must not contain spaces or quotes");
	return [
		`version: ${input.version}`,
		"files:",
		`  - url: ${input.fileName}`,
		`    sha512: ${input.sha512}`,
		`    size: ${input.size}`,
		`path: ${input.fileName}`,
		`sha512: ${input.sha512}`,
		`releaseDate: '${input.releaseDate}'`,
		"",
	].join("\n");
}

// ---------------------------------------------------------------------------
// Command line for the workflow. Reads lists on stdin, one entry per line.
//   next-version                    tags on stdin   -> the next version
//   app-changed                     files on stdin  -> "true" or "false"
//   prune [keep]                    tags on stdin   -> tags to delete, one per line
//   latest-yml <installer> <version> <out>          -> writes the update file
// ---------------------------------------------------------------------------
function lines(): string[] {
	return readFileSync(0, "utf8").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function main(argv: string[]): void {
	const [command, ...rest] = argv;
	if (command === "next-version") {
		process.stdout.write(`${nextVersion(lines())}\n`);
	} else if (command === "app-changed") {
		process.stdout.write(`${appChanged(lines())}\n`);
	} else if (command === "prune") {
		const out = releasesToPrune(lines(), rest[0] === undefined ? KEEP_RELEASES : Number(rest[0]));
		if (out.length) process.stdout.write(`${out.join("\n")}\n`);
	} else if (command === "latest-yml") {
		const [installer, version, outFile] = rest;
		if (!installer || !version || !outFile) throw new Error("usage: latest-yml <installer> <version> <out>");
		const name = installer.replaceAll("\\", "/").split("/").pop() as string;
		const yml = buildLatestYml({
			version,
			fileName: name,
			sha512: sha512Base64(readFileSync(installer)),
			size: statSync(installer).size,
			releaseDate: new Date().toISOString(),
		});
		writeFileSync(outFile, yml);
	} else {
		throw new Error(`unknown command: ${command ?? "(none)"}`);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		main(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
}
