// @vitest-environment node
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rotateDaemonLog, startDaemonLogRotation } from "./daemon-log";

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
			expect(rotateDaemonLog(log, 4)).toBe(false);
			expect(readFileSync(log, "utf8")).toBe("old lines from before");
			expect(existsSync(`${log}.1`)).toBe(false);
		});

		it("moves an oversized log aside, whole", () => {
			writeFileSync(log, "old lines from before");
			startDaemonLogRotation(log, 4);
			expect(readFileSync(`${log}.before-rotation`, "utf8")).toBe("old lines from before");
			expect(readFileSync(log, "utf8")).toMatch(/^AO: moved the previous daemon\.log \(21 bytes\)/);
			expect(existsSync(`${log}.1`)).toBe(false);
		});

		it("rotates only what is written afterwards and leaves the old log alone", () => {
			writeFileSync(log, "old lines from before");
			startDaemonLogRotation(log, 4);
			writeFileSync(log, "n".repeat(300));
			expect(rotateDaemonLog(log, 200)).toBe(true);
			// A later start moves nothing again.
			writeFileSync(log, "m".repeat(300));
			startDaemonLogRotation(log, 200);
			expect(readFileSync(log, "utf8")).toBe("m".repeat(300));
			expect(readFileSync(`${log}.before-rotation`, "utf8")).toBe("old lines from before");
		});

		it("moves nothing when the log is small, and rotates it later", () => {
			writeFileSync(log, "tiny");
			startDaemonLogRotation(log, 10);
			expect(existsSync(`${log}.before-rotation`)).toBe(false);
			expect(readFileSync(log, "utf8")).toBe("tiny");
			writeFileSync(log, "x".repeat(20));
			expect(rotateDaemonLog(log, 10)).toBe(true);
		});

		it("never overwrites a copy that was already moved aside", () => {
			writeFileSync(`${log}.before-rotation`, "kept");
			writeFileSync(log, "newer and large");
			startDaemonLogRotation(log, 4);
			expect(readFileSync(`${log}.before-rotation`, "utf8")).toBe("kept");
			expect(readFileSync(log, "utf8")).toBe("newer and large");
		});

		it("starts without a log at all", () => {
			startDaemonLogRotation(log, 4);
			expect(existsSync(log)).toBe(false);
			expect(existsSync(`${log}.rotation-started`)).toBe(true);
		});
	});

	it("leaves a log under the limit alone", () => {
		writeFileSync(log, "0123456789");
		expect(rotateDaemonLog(log, 10)).toBe(false);
		expect(readFileSync(log, "utf8")).toBe("0123456789");
		expect(existsSync(`${log}.1`)).toBe(false);
	});

	it("keeps the newest part in daemon.log.1 and starts the log again", () => {
		writeFileSync(log, "old-old-newest");
		expect(rotateDaemonLog(log, 6)).toBe(true);
		expect(readFileSync(`${log}.1`, "utf8")).toBe("newest");
		expect(readFileSync(log, "utf8")).toMatch(/^AO: rotated daemon\.log .*14 bytes/);
		expect(existsSync(`${log}.1.tmp`)).toBe(false);
	});

	it("replaces the previous file so there are never more than two", () => {
		writeFileSync(`${log}.1`, "ancient");
		writeFileSync(log, "x".repeat(20));
		rotateDaemonLog(log, 8);
		expect(readFileSync(`${log}.1`, "utf8")).toBe("x".repeat(8));
	});

	it("keeps receiving lines from a writer that holds the log open", () => {
		const fd = openSync(log, "a");
		try {
			writeSync(fd, "y".repeat(32));
			expect(rotateDaemonLog(log, 16)).toBe(true);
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
		expect(rotateDaemonLog(log, 1)).toBe(false);
		expect(rotateDaemonLog(dir, 0)).toBe(false);
	});
});
