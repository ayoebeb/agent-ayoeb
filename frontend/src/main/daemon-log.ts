/**
 * Keeps ~/.ao/daemon.log at two files of at most 50 MB: daemon.log and
 * daemon.log.1.
 *
 * Rotation is off until the user turns it on (Settings, General, Storage): it
 * drops old lines, and nothing AO removes is removed without that. The daemon
 * mirrors the setting into a flag file next to the log (daemon-log-rotation,
 * written by backend/internal/diskguard/logflag.go); no file means off. Off, this
 * only notes in daemon.log, at most once a day, what rotation would drop.
 *
 * Rotation only ever drops lines written after it started. A log that was
 * already too large at that first start is renamed, untouched, to
 * daemon.log.before-rotation, and only when rotation is on; `ao disk --temp`
 * lists it and removing it is the user's call.
 *
 * The keep-alive daemon holds daemon.log open for as long as it runs, so the
 * file cannot be renamed out from under it. Rotation copies the newest part to
 * daemon.log.1 and truncates daemon.log in place; the daemon's descriptor is in
 * append mode, so its next line lands at the start.
 */
import path from "node:path";
import {
	appendFileSync,
	closeSync,
	lstatSync,
	readFileSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
	truncateSync,
	writeFileSync,
	writeSync,
} from "node:fs";

export const DAEMON_LOG_MAX_BYTES = 50 * 1024 * 1024;
export const DAEMON_LOG_CHECK_MS = 10 * 60 * 1000;

const CHUNK_BYTES = 1024 * 1024;

const flagPath = (logPath: string) => path.join(path.dirname(logPath), "daemon-log-rotation");
const dryRunNotedPath = (logPath: string) => `${logPath}.dry-run-noted`;
const DRY_RUN_NOTE_MS = 24 * 60 * 60 * 1000;

/** Whether the user has turned log rotation on; anything unreadable is off. */
export function rotationEnabled(logPath: string): boolean {
	try {
		return readFileSync(flagPath(logPath), "utf8").trim() === "on";
	} catch {
		return false;
	}
}

const asidePath = (logPath: string) => `${logPath}.before-rotation`;
const startedPath = (logPath: string) => `${logPath}.rotation-started`;

function present(file: string): boolean {
	try {
		lstatSync(file);
		return true;
	} catch {
		return false;
	}
}

/** Whether the first start has dealt with the old log, so rotation may run. */
function rotationStarted(logPath: string): boolean {
	return present(startedPath(logPath)) || present(asidePath(logPath));
}

/**
 * The first start, called right before a new daemon is given the log, so nothing
 * is writing to it: Windows would let the rename through and the writer would
 * carry on into the renamed file. An oversized log is moved aside as it is. If
 * that fails, nothing is rotated until a later start manages it.
 */
export function startDaemonLogRotation(
	logPath: string,
	maxBytes: number = DAEMON_LOG_MAX_BYTES,
	enabled: boolean = rotationEnabled(logPath),
): void {
	if (!enabled || present(startedPath(logPath))) return;
	try {
		// An aside copy without the marker means the move already happened; it is
		// never overwritten.
		if (!present(asidePath(logPath)) && present(logPath)) {
			const stats = lstatSync(logPath);
			if (!stats.isFile()) return;
			if (stats.size > maxBytes) {
				renameSync(logPath, asidePath(logPath));
				appendFileSync(
					logPath,
					`AO: moved the previous daemon.log (${stats.size} bytes) to daemon.log.before-rotation, unchanged. Remove it yourself when you no longer need it.\n`,
				);
			}
		}
		writeFileSync(startedPath(logPath), `${new Date().toISOString()}\n`, { flag: "wx" });
	} catch (err) {
		console.warn(`AO: could not start rotating ${logPath}`, err);
	}
}

/** Rotates logPath when it is over maxBytes. Returns whether it did. */
export function rotateDaemonLog(
	logPath: string,
	maxBytes: number = DAEMON_LOG_MAX_BYTES,
	enabled: boolean = rotationEnabled(logPath),
): boolean {
	if (!enabled) {
		noteDryRun(logPath, maxBytes);
		return false;
	}
	if (!rotationStarted(logPath)) return false;
	let size: number;
	try {
		const stats = lstatSync(logPath);
		// A link is somebody's own arrangement: never truncate what it points at.
		if (!stats.isFile()) return false;
		size = stats.size;
	} catch {
		return false;
	}
	if (size <= maxBytes) return false;

	const previous = `${logPath}.1`;
	const partial = `${previous}.tmp`;
	try {
		copyTail(logPath, partial, size - maxBytes, size);
		renameSync(partial, previous);
		truncateSync(logPath, 0);
		appendFileSync(
			logPath,
			`AO: rotated daemon.log at ${new Date().toISOString()}: ${size} bytes, newest ${maxBytes} kept in daemon.log.1\n`,
		);
		return true;
	} catch (err) {
		console.warn(`AO: could not rotate ${logPath}`, err);
		try {
			rmSync(partial, { force: true });
		} catch {
			// best-effort: the next rotation replaces it
		}
		return false;
	}
}

/**
 * Rotation is off: say, at most once a day, how big the log is and what rotation
 * would drop, so the user can decide to turn it on. Nothing is changed but this
 * one line.
 */
function noteDryRun(logPath: string, maxBytes: number): void {
	try {
		const stats = lstatSync(logPath);
		if (!stats.isFile() || stats.size <= maxBytes) return;
		try {
			if (Date.now() - lstatSync(dryRunNotedPath(logPath)).mtimeMs < DRY_RUN_NOTE_MS) return;
		} catch {
			// never noted
		}
		let previous = 0;
		try {
			previous = lstatSync(`${logPath}.1`).size;
		} catch {
			// no earlier rotation
		}
		const dropped = stats.size - maxBytes + previous;
		appendFileSync(
			logPath,
			`AO: dry run: daemon.log is ${stats.size} bytes. With log rotation on it would keep the newest ${maxBytes} bytes in daemon.log.1 and drop ${dropped} bytes of older lines. Rotation is off: turn it on in Settings, General, Storage.\n`,
		);
		writeFileSync(dryRunNotedPath(logPath), `${new Date().toISOString()}\n`);
	} catch (err) {
		console.warn(`AO: could not note the log rotation dry run for ${logPath}`, err);
	}
}

function copyTail(from: string, to: string, start: number, end: number): void {
	rmSync(to, { force: true });
	const source = openSync(from, "r");
	try {
		const target = openSync(to, "wx");
		try {
			const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, end - start));
			let position = start;
			while (position < end) {
				const read = readSync(source, buffer, 0, Math.min(buffer.length, end - position), position);
				if (read === 0) break;
				writeSync(target, buffer, 0, read);
				position += read;
			}
		} finally {
			closeSync(target);
		}
	} finally {
		closeSync(source);
	}
}

let watched: ReturnType<typeof setInterval> | undefined;

/** Rotates now and keeps checking while the app runs. Safe to call again. */
export function keepDaemonLogRotated(logPath: string): void {
	rotateDaemonLog(logPath);
	if (watched !== undefined) return;
	watched = setInterval(() => rotateDaemonLog(logPath), DAEMON_LOG_CHECK_MS);
	watched.unref?.();
}
