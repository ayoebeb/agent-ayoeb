import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const frontendRoot = resolve(scriptsDir, "..");
const repoRoot = resolve(frontendRoot, "..");

export const phoneAppBuildDir = join(frontendRoot, "dist-pwa");
/** The folder the daemon embeds (backend/internal/mobilepwa). It is git-ignored except for .gitkeep. */
export const phoneAppEmbedDir = join(repoRoot, "backend", "internal", "mobilepwa", "app");

/** Empties dir but keeps the .gitkeep that holds it in git. */
export function clearEmbedDir(dir = phoneAppEmbedDir) {
	mkdirSync(dir, { recursive: true });
	for (const entry of readdirSync(dir)) {
		if (entry === ".gitkeep") continue;
		rmSync(join(dir, entry), { recursive: true, force: true });
	}
}

/** Copies a finished phone-app build into the folder the daemon embeds. */
export function installPhoneApp(from = phoneAppBuildDir, to = phoneAppEmbedDir) {
	if (!existsSync(join(from, "index.html"))) {
		throw new Error(`The phone app build has no index.html in ${from}`);
	}
	clearEmbedDir(to);
	cpSync(from, to, { recursive: true });
}

/** The environment of the phone app build: the caller's, with NODE_ENV forced to production. */
export function phoneBuildEnv(env = process.env) {
	return { ...env, NODE_ENV: "production" };
}

/** Builds the phone web app and puts it where the daemon build embeds it. */
export function buildPhoneApp() {
	const viteBin = join(frontendRoot, "node_modules", "vite", "bin", "vite.js");
	const result = spawnSync(process.execPath, [viteBin, "build", "--mode", "production", "--config", join(frontendRoot, "vite.pwa.config.ts")], {
		cwd: frontendRoot,
		// Always the production build: an inherited NODE_ENV=development (the daily app runs with it)
		// would ship React's development build to the phone, with its double-mounting StrictMode.
		env: phoneBuildEnv(),
		stdio: "inherit",
		windowsHide: true,
	});
	if (result.error || result.status !== 0) {
		throw new Error(`The phone app build failed${result.error ? `: ${result.error.message}` : ""}`);
	}
	installPhoneApp();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		buildPhoneApp();
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	}
}
