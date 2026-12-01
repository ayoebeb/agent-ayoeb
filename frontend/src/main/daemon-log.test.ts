// @vitest-environment node
import {
	closeSync,
	existsSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rotateDaemonLog, rotationEnabled, startDaemonLogRotation } from "./daemon-log";

describe("rotateDaemonLog", () => {
	let dir: string;
	let log: string;

	beforeEach(() => {
		dir = mkdtempSync(path.join(os.tmpdir(), "ao-daemon-log-"));
		log = path.join(dir, "daemon.log");
		// Rotation has started, except where a test is about the first start.
		writeFileSync(`${log}.rotation-started`, "");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	describe("first start", () => {
		beforeEach(() => {
			rmSync(`${log}.rotation-started`);
		});

		it("never truncates a log from before rotation started", () => {
			writeFileSync(log, "old lines from before");
			expect(rotateDaemonLog(log, 4, true)).toBe(false);
			expect(readFileSync(log, "utf8")).toBe("old lines from before");
			expect(existsSync(`${log}.1`)).toBe(false);
		});

		it("moves an oversized log aside, whole", () => {
			writeFileSync(log, "old lines from before");
			startDaemonLogRotation(log, 4, true);
			expect(readFileSync(`${log}.before-rotation`, "utf8")).toBe("old lines from before");
			expect(readFileSync(log, "utf8")).toMatch(/^AO: moved the previous daemon\.log \(21 bytes\)/);
			expect(existsSync(`${log}.1`)).toBe(false);
		});

		it("rotates only what is written afterwards and leaves the old log alone", () => {
			writeFileSync(log, "old lines from before");
			startDaemonLogRotation(log, 4, true);
			writeFileSync(log, "n".repeat(300));
			expect(rotateDaemonLog(log, 200, true)).toBe(true);
			// A later start moves nothing again.
			writeFileSync(log, "m".repeat(300));
			startDaemonLogRotation(log, 200, true);
			expect(readFileSync(log, "utf8")).toBe("m".repeat(300));
			expect(readFileSync(`${log}.before-rotation`, "utf8")).toBe("old lines from before");
		});

		it("moves nothing when the log is small, and rotates it later", () => {
			writeFileSync(log, "tiny");
			startDaemonLogRotation(log, 10, true);
			expect(existsSync(`${log}.before-rotation`)).toBe(false);
			expect(readFileSync(log, "utf8")).toBe("tiny");
			writeFileSync(log, "x".repeat(20));
			expect(rotateDaemonLog(log, 10, true)).toBe(true);
		});

		it("never overwrites a copy that was already moved aside", () => {
			writeFileSync(`${log}.before-rotation`, "kept");
			writeFileSync(log, "newer and large");
			startDaemonLogRotation(log, 4, true);
			expect(readFileSync(`${log}.before-rotation`, "utf8")).toBe("kept");
			expect(readFileSync(log, "utf8")).toBe("newer and large");
		});

		it("starts without a log at all", () => {
			startDaemonLogRotation(log, 4, true);
			expect(existsSync(log)).toBe(false);
			expect(existsSync(`${log}.rotation-started`)).toBe(true);
		});
	});

	it("leaves a log under the limit alone", () => {
		writeFileSync(log, "0123456789");
		expect(rotateDaemonLog(log, 10, true)).toBe(false);
		expect(readFileSync(log, "utf8")).toBe("0123456789");
		expect(existsSync(`${log}.1`)).toBe(false);
	});

	it("keeps the newest part in daemon.log.1 and starts the log again", () => {
		writeFileSync(log, "old-old-newest");
		expect(rotateDaemonLog(log, 6, true)).toBe(true);
		expect(readFileSync(`${log}.1`, "utf8")).toBe("newest");
		expect(readFileSync(log, "utf8")).toMatch(/^AO: rotated daemon\.log .*14 bytes/);
		expect(existsSync(`${log}.1.tmp`)).toBe(false);
	});

	it("replaces the previous file so there are never more than two", () => {
		writeFileSync(`${log}.1`, "ancient");
		writeFileSync(log, "x".repeat(20));
		rotateDaemonLog(log, 8, true);
		expect(readFileSync(`${log}.1`, "utf8")).toBe("x".repeat(8));
	});

	it("keeps receiving lines from a writer that holds the log open", () => {
		const fd = openSync(log, "a");
		try {
			writeSync(fd, "y".repeat(32));
			expect(rotateDaemonLog(log, 16, true)).toBe(true);
			writeSync(fd, "after\n");
		} finally {
			closeSync(fd);
		}
		const content = readFileSync(log, "utf8");
		expect(content.endsWith("after\n")).toBe(true);
		// No hole of NUL bytes where the truncated content used to be.
		expect(content).not.toContain("\0");
	});

	it("does nothing for a missing log or a directory", () => {
		expect(rotateDaemonLog(log, 1, true)).toBe(false);
		expect(rotateDaemonLog(dir, 0, true)).toBe(false);
	});
});

// Rotation drops old lines, so it is off until the user turns it on.
describe("rotation switched off", () => {
	let dir: string;
	let log: string;

	beforeEach(() => {
		dir = mkdtempSync(path.join(os.tmpdir(), "ao-daemon-log-off-"));
		log = path.join(dir, "daemon.log");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("is off without a flag file and on only for the word on", () => {
		expect(rotationEnabled(log)).toBe(false);
		writeFileSync(path.join(dir, "daemon-log-rotation"), "off\n");
		expect(rotationEnabled(log)).toBe(false);
		writeFileSync(path.join(dir, "daemon-log-rotation"), "garbage");
		expect(rotationEnabled(log)).toBe(false);
		writeFileSync(path.join(dir, "daemon-log-rotation"), "on\n");
		expect(rotationEnabled(log)).toBe(true);
	});

	it("never moves an oversized log aside or starts rotation", () => {
		writeFileSync(log, "old lines from before");
		startDaemonLogRotation(log, 4);
		expect(readFileSync(log, "utf8")).toBe("old lines from before");
		expect(existsSync(`${log}.before-rotation`)).toBe(false);
		expect(existsSync(`${log}.rotation-started`)).toBe(false);
	});

	it("never rotates, even when rotation had started before", () => {
		writeFileSync(`${log}.rotation-started`, "");
		writeFileSync(log, "x".repeat(300));
		expect(rotateDaemonLog(log, 200)).toBe(false);
		expect(existsSync(`${log}.1`)).toBe(false);
		expect(readFileSync(log, "utf8").startsWith("x".repeat(300))).toBe(true);
	});

	it("notes what it would drop, once a day, and changes nothing else", () => {
		writeFileSync(`${log}.1`, "p".repeat(50));
		writeFileSync(log, "x".repeat(300));
		rotateDaemonLog(log, 200);
		rotateDaemonLog(log, 200);
		const content = readFileSync(log, "utf8");
		expect(content.startsWith("x".repeat(300))).toBe(true);
		const notes = content.match(/AO: dry run: daemon\.log is 300 bytes/g) ?? [];
		expect(notes).toHaveLength(1);
		// 300 - 200 older bytes plus the 50 of the file that would be replaced.
		expect(content).toContain("drop 150 bytes");
		expect(readFileSync(`${log}.1`, "utf8")).toBe("p".repeat(50));

		// The next day it says so again.
		const past = new Date(Date.now() - 25 * 60 * 60 * 1000);
		utimesSync(`${log}.dry-run-noted`, past, past);
		rotateDaemonLog(log, 200);
		expect((readFileSync(log, "utf8").match(/AO: dry run:/g) ?? []).length).toBe(2);
	});

	it("says nothing about a log that is small enough", () => {
		writeFileSync(log, "tiny");
		rotateDaemonLog(log, 200);
		expect(readFileSync(log, "utf8")).toBe("tiny");
	});
});

