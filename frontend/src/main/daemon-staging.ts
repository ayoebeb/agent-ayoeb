import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

// The installed Windows app must not run its daemon from the install folder.
// The NSIS installer and uninstaller stop EVERY process whose exe lives in that
// folder, and the daemon's session hosts are copies of the daemon exe: updating
// or uninstalling would kill every running agent. So the daemon (and with it
// every session host it starts, and the `ao` that sessions put on their PATH) runs
// from a copy under the AO home, like the daily run keeps one per build.
//
//   <aoHome>/app-bin/<version>-<size>-<mtime>/daemon/ao.exe
//   <aoHome>/app-bin/<version>-<size>-<mtime>/browser-extension/   (the daemon finds it beside daemon/)
//   <aoHome>/bin/ao.exe                                           (stable `ao` for the user's PATH)
//
// Everything stays under the AO home (AGENTS.md hard rule).

const COMPLETE_MARKER = ".complete";
const APP_BIN_DIR = "app-bin";
const STABLE_BIN_DIR = "bin";

export type StagedDaemon = {
	/** Absolute path of the staged ao.exe. */
	command: string;
	/** The folder holding daemon/ and browser-extension/ for this build. */
	root: string;
};

function buildKey(version: string, size: number, mtimeMs: number): string {
	const safeVersion = version.replace(/[^0-9A-Za-z.+-]/g, "_");
	return `${safeVersion}-${size}-${Math.trunc(mtimeMs)}`;
}

/**
 * True when the running daemon is a staged copy of an OLDER build: its exe sits
 * under `<aoHome>/app-bin` but is not the copy this app version staged. After an
 * update the new app then replaces it (a graceful shutdown; session hosts detach
 * and are adopted again) so the window never talks to a daemon from another build.
 * A daemon from anywhere else (daily run, `ao start`, a dev build) is left alone.
 */
export function isOutdatedStagedDaemon(input: {
	runningExecutable: string | undefined;
	stagedCommand: string | undefined;
	aoHome: string;
}): boolean {
	const { runningExecutable, stagedCommand, aoHome } = input;
	if (!runningExecutable || !stagedCommand) return false;
	const norm = (p: string) => path.resolve(p).toLowerCase();
	const root = norm(path.join(aoHome, APP_BIN_DIR)) + path.sep;
	const running = norm(runningExecutable);
	return running.startsWith(root) && running !== norm(stagedCommand);
}

/**
 * Copies the bundled daemon (and the browser extension it expects beside it) to
 * a per-build folder under `aoHome` and returns the staged path. Idempotent: an
 * existing complete copy is reused. Throws when the source is missing or the
 * copy cannot be made; the caller decides what to do then.
 */
export function stageWindowsDaemon(input: {
	resourcesDir: string;
	aoHome: string;
	version: string;
	/** How many build folders to keep, the current one included. */
	keep?: number;
}): StagedDaemon {
	const sourceExe = path.join(input.resourcesDir, "daemon", "ao.exe");
	const stat = statSync(sourceExe);
	const key = buildKey(input.version, stat.size, stat.mtimeMs);
	const parent = path.join(input.aoHome, APP_BIN_DIR);
	const root = path.join(parent, key);
	const command = path.join(root, "daemon", "ao.exe");

	if (!existsSync(path.join(root, COMPLETE_MARKER)) || !existsSync(command)) {
		mkdirSync(parent, { recursive: true });
		const temporary = `${root}.tmp-${process.pid}-${Date.now()}`;
		try {
			mkdirSync(path.join(temporary, "daemon"), { recursive: true });
			copyFileSync(sourceExe, path.join(temporary, "daemon", "ao.exe"));
			const extension = path.join(input.resourcesDir, "browser-extension");
			if (existsSync(extension)) cpSync(extension, path.join(temporary, "browser-extension"), { recursive: true });
			writeFileSync(path.join(temporary, COMPLETE_MARKER), "");
			// A half-made folder (marker missing) from a crashed run is replaced.
			rmSync(root, { recursive: true, force: true });
			renameSync(temporary, root);
		} catch (error) {
			// A concurrent launch may have won the rename; a complete copy is all we need.
			if (!existsSync(path.join(root, COMPLETE_MARKER)) || !existsSync(command)) throw error;
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	}

	pruneOldBuilds(parent, key, input.keep ?? 3);
	return { command, root };
}

function pruneOldBuilds(parent: string, currentKey: string, keep: number): void {
	let entries: { name: string; mtimeMs: number }[];
	try {
		entries = readdirSync(parent)
			.filter((name) => name !== currentKey && !name.includes(".tmp-"))
			.map((name) => ({ name, mtimeMs: statSync(path.join(parent, name)).mtimeMs }))
			.sort((a, b) => b.mtimeMs - a.mtimeMs);
	} catch {
		return;
	}
	for (const entry of entries.slice(Math.max(0, keep - 1))) {
		try {
			// A build whose daemon or session hosts still run keeps its exe locked:
			// the delete fails, the folder stays, and the next launch tries again.
			rmSync(path.join(parent, entry.name), { recursive: true, force: true });
		} catch {
			// In use.
		}
	}
}

/**
 * Keeps `<aoHome>/bin/ao.exe` equal to the staged daemon, so a user PATH entry
 * pointing at `<aoHome>/bin` always finds the `ao` of the build that runs.
 * Best effort: a running `ao.exe` there is locked and keeps its old copy until
 * the next launch. Returns whether the copy now matches.
 */
export function refreshStableCli(input: { stagedCommand: string; aoHome: string }): boolean {
	const dir = path.join(input.aoHome, STABLE_BIN_DIR);
	const target = path.join(dir, "ao.exe");
	try {
		const source = statSync(input.stagedCommand);
		try {
			const current = statSync(target);
			if (current.size === source.size && current.mtimeMs >= source.mtimeMs) return true;
		} catch {
			// Not there yet.
		}
		mkdirSync(dir, { recursive: true });
		const temporary = `${target}.tmp-${process.pid}`;
		try {
			copyFileSync(input.stagedCommand, temporary);
			renameSync(temporary, target);
		} finally {
			rmSync(temporary, { force: true });
		}
		return true;
	} catch {
		return false;
	}
}
