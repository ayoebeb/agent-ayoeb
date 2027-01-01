import { appendFileSync, closeSync, copyFileSync, existsSync, openSync, readSync, renameSync, statSync, truncateSync, unlinkSync } from "node:fs";
import { appendFile, copyFile, open, rename, rm, stat, truncate } from "node:fs/promises";

/**
 * Size limits for ~/.ao/daemon.log. The keep-alive daemon writes its stdout and
 * stderr straight into that file through an inherited handle, so nothing else
 * limited it and it grew without end. The file is kept at most this big and one
 * older copy (`daemon.log.1`) is kept next to it, so the logs never take more
 * than twice this on disk.
 */
export const DAEMON_LOG_MAX_BYTES = 32 * 1024 * 1024;

/** How often a running app checks the size of the log the live daemon writes. */
export const DAEMON_LOG_CHECK_INTERVAL_MS = 10 * 60 * 1000;

export type DaemonLogRotation = "unneeded" | "renamed" | "copied" | "failed";

/** The one older log kept next to the current one. */
export function olderDaemonLogPath(logPath: string): string {
	return `${logPath}.1`;
}

/**
 * Moves the log to `<log>.1` (replacing the previous older log) once it holds
 * `maxBytes` or more, so a new one starts empty. Returns what happened:
 *
 * - `unneeded`: the log is missing or small; nothing changed.
 * - `renamed`: the whole file was renamed. Use this only when no process is
 *   still writing to the log: a writer keeps writing into the renamed file. For
 *   a log a running daemon writes to, use {@link rotateDaemonLogInPlace}.
 * - `copied`: the file is held open by someone who did not allow a rename, so
 *   its content was copied to `<log>.1` and the log was emptied in place. The
 *   daemon opens the log for append, so its next line lands at the start of the
 *   emptied file; only a line written between the copy and the emptying could
 *   be lost, and the copy is topped up with what arrived meanwhile.
 * - `failed`: the file could not be moved or emptied (another program keeps it
 *   open without sharing). The log is left exactly as it was.
 *
 * It never throws: a log that cannot be rotated must not stop the daemon.
 */
export function rotateDaemonLog(logPath: string, options: { maxBytes?: number } = {}): DaemonLogRotation {
	const maxBytes = options.maxBytes ?? DAEMON_LOG_MAX_BYTES;
	try {
		const info = statSync(logPath);
		if (!info.isFile() || info.size < maxBytes) return "unneeded";
	} catch {
		return "unneeded";
	}
	const older = olderDaemonLogPath(logPath);
	try {
		renameSync(logPath, older);
		return "renamed";
	} catch {
		// A handle opened without delete sharing blocks the rename on Windows.
		// Fall through to copy and empty, which only needs write sharing.
	}
	return copyAndEmptySync(logPath, older) ? "copied" : "failed";
}

function copyAndEmptySync(logPath: string, older: string): boolean {
	const staging = `${older}.tmp`;
	try {
		copyFileSync(logPath, staging);
		// Whatever the daemon wrote while the file was being copied.
		const grown = statSync(logPath).size;
		const copied = statSync(staging).size;
		if (grown > copied) appendFileSync(staging, readRangeSync(logPath, copied, grown));
		truncateSync(logPath, 0);
		renameSync(staging, older);
		return true;
	} catch {
		try {
			if (existsSync(staging)) unlinkSync(staging);
		} catch {
			// best effort
		}
		return false;
	}
}

function readRangeSync(path: string, from: number, to: number): Buffer {
	const fd = openSync(path, "r");
	try {
		const out = Buffer.alloc(Math.max(0, to - from));
		let read = 0;
		while (read < out.length) {
			const n = readSync(fd, out, read, out.length - read, from + read);
			if (n === 0) break;
			read += n;
		}
		return out.subarray(0, read);
	} finally {
		closeSync(fd);
	}
}

/**
 * Same as {@link rotateDaemonLog}, for the log a running daemon
 * is writing to, but without blocking the app while a large file is copied.
 */
export async function rotateDaemonLogInPlace(logPath: string, options: { maxBytes?: number } = {}): Promise<DaemonLogRotation> {
	const maxBytes = options.maxBytes ?? DAEMON_LOG_MAX_BYTES;
	try {
		const info = await stat(logPath);
		if (!info.isFile() || info.size < maxBytes) return "unneeded";
	} catch {
		return "unneeded";
	}
	const older = olderDaemonLogPath(logPath);
	const staging = `${older}.tmp`;
	try {
		await copyFile(logPath, staging);
		const grown = (await stat(logPath)).size;
		const copied = (await stat(staging)).size;
		if (grown > copied) {
			const handle = await open(logPath, "r");
			try {
				const extra = Buffer.alloc(grown - copied);
				const { bytesRead } = await handle.read(extra, 0, extra.length, copied);
				await appendFile(staging, extra.subarray(0, bytesRead));
			} finally {
				await handle.close();
			}
		}
		await truncate(logPath, 0);
		await rename(staging, older);
		return "copied";
	} catch {
		await rm(staging, { force: true }).catch(() => undefined);
		return "failed";
	}
}

/**
 * Checks the log on a timer while the app runs, because the daemon keeps
 * writing to it after it starts. The timer does not keep the app alive.
 * Returns a function that stops it.
 */
export function watchDaemonLogSize(logPath: string, options: { intervalMs?: number; maxBytes?: number; onRotated?: (result: DaemonLogRotation) => void } = {}): () => void {
	let busy = false;
	const timer = setInterval(() => {
		if (busy) return;
		busy = true;
		void rotateDaemonLogInPlace(logPath, { maxBytes: options.maxBytes })
			.then((result) => {
				if (result !== "unneeded") options.onRotated?.(result);
			})
			.finally(() => {
				busy = false;
			});
	}, options.intervalMs ?? DAEMON_LOG_CHECK_INTERVAL_MS);
	timer.unref();
	return () => clearInterval(timer);
}
