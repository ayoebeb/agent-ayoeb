// Prints the repo-relative files the phone web app (src/pwa) is built from, one per line,
// as they are at a git revision. The daily updater uses it to know when a commit changes the
// phone app, which is embedded in the daemon binary (build-daemon.mjs -> build-phone-app.mjs).
//
// Usage: node scripts/phone-app-inputs.mjs [--rev <rev>] [--repo <dir>]
// The inputs are the build files, the lockfile, everything under src/pwa that the build uses
// (index.html, public/, and the import closure of main.tsx, including files outside src/pwa
// such as src/api and src/renderer/lib), found by following import/export/CSS @import specifiers.
import { execFileSync } from "node:child_process";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FIXED = [
	"frontend/vite.pwa.config.ts",
	"frontend/scripts/build-phone-app.mjs",
	"frontend/scripts/build-daemon.mjs",
	"frontend/package.json",
	"frontend/package-lock.json",
	"frontend/src/pwa/index.html",
	"frontend/src/pwa/main.tsx",
];
const PUBLIC_DIR = "frontend/src/pwa/public/";
const EXTS = ["", ".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".css", ".json"];
const SPEC = /(?:^|[\s;}])(import|export)(\s+type\b)?[^"';]*?\bfrom\s*["']([^"']+)["']|(?:\bimport\s*\(\s*|^\s*import\s+|@import\s+(?:url\()?\s*)["']([^"']+)["']/gm;

export function collectPhoneAppInputs({ repo, rev = "HEAD" }) {
	const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
	const tracked = new Set(git("ls-tree", "-r", "--name-only", rev, "--", "frontend", "packages").split("\n").filter(Boolean));
	const found = new Set();
	const queue = [];
	const add = (path) => {
		if (tracked.has(path) && !found.has(path)) {
			found.add(path);
			queue.push(path);
		}
	};
	for (const f of FIXED) add(f);
	for (const f of tracked) if (f.startsWith(PUBLIC_DIR)) add(f);
	while (queue.length) {
		const file = queue.pop();
		if (!file.startsWith("frontend/src/") || !/\.(m?[jt]sx?|css)$/.test(file)) continue;
		const text = git("show", `${rev}:${file}`);
		for (const m of text.matchAll(SPEC)) {
			const spec = m[3] || m[4];
			const typeOnly = Boolean(m[2]);
			if (!spec.startsWith(".")) continue;
			const base = posix.normalize(posix.join(posix.dirname(file), spec));
			const candidates = [...EXTS.map((e) => base + e), ...EXTS.map((e) => `${base}/index${e}`)];
			const hit = candidates.find((c) => tracked.has(c));
			if (!hit) continue;
			// A type-only import is erased by the build: the file counts as an input
			// (a conservative false rebuild is cheap) but its own imports are not followed.
			if (typeOnly) {
				if (!found.has(hit) && tracked.has(hit)) found.add(hit);
			} else add(hit);
		}
	}
	return [...found].sort();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const arg = (name, fallback) => {
		const i = process.argv.indexOf(name);
		return i >= 0 ? process.argv[i + 1] : fallback;
	};
	const repo = resolve(arg("--repo", resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")));
	process.stdout.write(collectPhoneAppInputs({ repo, rev: arg("--rev", "HEAD") }).join("\n") + "\n");
}
