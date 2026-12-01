/**
 * Keeps ~/.ao/daemon.log at two files of at most 50 MB: daemon.log and
 * daemon.log.1.
 *
 * Rotation only ever drops lines written after it started. A log that was
 * already too large at that first start is renamed, untouched, to
 * daemon.log.before-rotation; `ao disk --temp` lists it and removing it is the
 * user's call.
 *
 * The keep-alive daemon holds daemon.log open for as long as it runs, so the
 * file cannot be renamed out from under it. Rotation copies the newest part to
 * daemon.log.1 and truncates daemon.log in place; the daemon's descriptor is in
 * append mode, so its next line lands at the start.
 */
import {
	appendFileSync,
	closeSync,
	lstatSync,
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
export function startDaemonLogRotation(logPath: string, maxBytes: number = DAEMON_LOG_MAX_BYTES): void {
	if (present(startedPath(logPath))) return;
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
export function rotateDaemonLog(logPath: string, maxBytes: number = DAEMON_LOG_MAX_BYTES): boolean {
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
