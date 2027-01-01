// @vitest-environment node
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DAEMON_LOG_MAX_BYTES, olderDaemonLogPath, rotateDaemonLog, rotateDaemonLogInPlace, watchDaemonLogSize } from "./daemon-log-rotation";

let dir: string;
let log: string;
const MAX = 1000;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ao-daemon-log-"));
	log = join(dir, "daemon.log");
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
});

const big = (label: string) => `${label}\n`.padEnd(MAX + 10, "x");

describe("rotateDaemonLog", () => {
	it("leaves a missing or small log alone", () => {
		expect(rotateDaemonLog(log, { maxBytes: MAX })).toBe("unneeded");
		writeFileSync(log, "small\n");
		expect(rotateDaemonLog(log, { maxBytes: MAX })).toBe("unneeded");
		expect(readFileSync(log, "utf8")).toBe("small\n");
		expect(existsSync(olderDaemonLogPath(log))).toBe(false);
	});

	it("keeps a limit of 32 MB", () => {
		expect(DAEMON_LOG_MAX_BYTES).toBe(32 * 1024 * 1024);
	});

	it("turns a large existing log into the one older log, without deleting it", () => {
		writeFileSync(log, big("legacy"));
		expect(rotateDaemonLog(log, { maxBytes: MAX })).toBe("renamed");
		expect(readFileSync(olderDaemonLogPath(log), "utf8")).toBe(big("legacy"));
		expect(existsSync(log)).toBe(false);
	});

	it("keeps only one older log: the next rotation replaces it", () => {
		writeFileSync(log, big("first"));
		rotateDaemonLog(log, { maxBytes: MAX });
		writeFileSync(log, big("second"));
		expect(rotateDaemonLog(log, { maxBytes: MAX })).toBe("renamed");
		expect(readFileSync(olderDaemonLogPath(log), "utf8")).toBe(big("second"));
		expect(existsSync(`${olderDaemonLogPath(log)}.tmp`)).toBe(false);
	});

	it("empties the log in place for a live daemon and the daemon's next line starts the new file", async () => {
		writeFileSync(log, big("old"));
		// The daemon's inherited handle: opened for append, kept open across the rotation.
		const daemonFd = openSync(log, "a");
		try {
			expect(await rotateDaemonLogInPlace(log, { maxBytes: MAX })).toBe("copied");
			writeSync(daemonFd, "after rotation\n");
		} finally {
			closeSync(daemonFd);
		}
		expect(readFileSync(olderDaemonLogPath(log), "utf8")).toBe(big("old"));
		expect(readFileSync(log, "utf8")).toBe("after rotation\n");
		expect(existsSync(`${olderDaemonLogPath(log)}.tmp`)).toBe(false);
	});

	it("does not lose lines that arrive while it runs: every line is in the log or the older log", async () => {
		writeFileSync(log, big("old"));
		const daemonFd = openSync(log, "a");
		try {
			for (let round = 0; round < 3; round++) {
				appendFileSync(log, big(`round${round}`));
				writeSync(daemonFd, `line-${round}\n`);
				await rotateDaemonLogInPlace(log, { maxBytes: MAX });
			}
		} finally {
			closeSync(daemonFd);
		}
		const all = readFileSync(olderDaemonLogPath(log), "utf8") + readFileSync(log, "utf8");
		expect(all).toContain("round2");
		expect(all).toContain("line-2");
		expect(statSync(log).size).toBeLessThan(MAX);
	});
});

describe("watchDaemonLogSize", () => {
	it("rotates a log that grew while the app runs, and stops when told", async () => {
		writeFileSync(log, "small\n");
		const seen: string[] = [];
		const stop = watchDaemonLogSize(log, { intervalMs: 20, maxBytes: MAX, onRotated: (r) => seen.push(r) });
		try {
			await new Promise((r) => setTimeout(r, 80));
			expect(seen).toEqual([]);
			appendFileSync(log, big("grown"));
			await vi.waitFor(() => expect(seen).toEqual(["copied"]));
			expect(statSync(log).size).toBe(0);
		} finally {
			stop();
		}
		appendFileSync(log, big("again"));
		await new Promise((r) => setTimeout(r, 100));
		expect(seen).toEqual(["copied"]);
		expect(statSync(log).size).toBeGreaterThan(MAX);
	});
});

// Windows lets a process open a file without allowing others to rename or
// write it. The daemon log must survive that: no exception, nothing lost.
describe.skipIf(process.platform !== "win32")("a log held open by another program on Windows", () => {
	function holdOpen(path: string, share: "Read" | "ReadWrite"): Promise<{ release: () => void }> {
		const script = `$f=[IO.File]::Open('${path.replace(/'/g, "''")}','Open','Read','${share}'); Write-Host ready; [Console]::In.ReadLine() | Out-Null; $f.Close()`;
		const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["pipe", "pipe", "ignore"] });
		return new Promise((resolve, reject) => {
			child.once("error", reject);
			child.stdout.on("data", (chunk: Buffer) => {
				if (chunk.toString().includes("ready")) resolve({ release: () => child.stdin.end("\n") });
			});
		});
	}

	it("cannot be renamed when the opener shares only reads, so the rotation fails and the log is untouched", async () => {
		writeFileSync(log, big("held"));
		const holder = await holdOpen(log, "Read");
		try {
			expect(rotateDaemonLog(log, { maxBytes: MAX })).toBe("failed");
			expect(await rotateDaemonLogInPlace(log, { maxBytes: MAX })).toBe("failed");
			expect(readFileSync(log, "utf8")).toBe(big("held"));
			expect(existsSync(`${olderDaemonLogPath(log)}.tmp`)).toBe(false);
		} finally {
			holder.release();
		}
	}, 30_000);

	it("falls back to copy and empty when the opener shares reads and writes but not deletes", async () => {
		writeFileSync(log, big("held"));
		const holder = await holdOpen(log, "ReadWrite");
		try {
			expect(rotateDaemonLog(log, { maxBytes: MAX })).toBe("copied");
			expect(readFileSync(olderDaemonLogPath(log), "utf8")).toBe(big("held"));
			expect(statSync(log).size).toBe(0);
		} finally {
			holder.release();
		}
	}, 30_000);
});
