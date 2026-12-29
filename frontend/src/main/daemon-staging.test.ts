// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOutdatedStagedDaemon, refreshStableCli, stageWindowsDaemon } from "./daemon-staging";

let root: string;
let resources: string;
let aoHome: string;

function writeDaemon(content: string, mtime?: Date): void {
	const exe = path.join(resources, "daemon", "ao.exe");
	mkdirSync(path.dirname(exe), { recursive: true });
	writeFileSync(exe, content);
	if (mtime) utimesSync(exe, mtime, mtime);
}

beforeEach(() => {
	root = mkdtempSync(path.join(tmpdir(), "ao-staging-"));
	resources = path.join(root, "install", "resources");
	aoHome = path.join(root, "home", ".ao");
	writeDaemon("daemon-v1", new Date("2026-01-01T00:00:00Z"));
	mkdirSync(path.join(resources, "browser-extension"), { recursive: true });
	writeFileSync(path.join(resources, "browser-extension", "manifest.json"), "{}");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("stageWindowsDaemon", () => {
	it("copies the daemon and the browser extension under the AO home, never inside the install folder", () => {
		const staged = stageWindowsDaemon({ resourcesDir: resources, aoHome, version: "1.2.3" });
		expect(staged.command.startsWith(path.join(aoHome, "app-bin"))).toBe(true);
		expect(path.basename(staged.command)).toBe("ao.exe");
		expect(path.relative(path.join(root, "install"), staged.command).startsWith("..")).toBe(true);
		expect(readFileSync(staged.command, "utf8")).toBe("daemon-v1");
		// The daemon finds the extension at <dir of daemon/>/browser-extension.
		expect(existsSync(path.join(path.dirname(path.dirname(staged.command)), "browser-extension", "manifest.json"))).toBe(true);
	});

	it("reuses a complete copy instead of copying again", () => {
		const first = stageWindowsDaemon({ resourcesDir: resources, aoHome, version: "1.2.3" });
		const before = statSync(first.command).mtimeMs;
		const second = stageWindowsDaemon({ resourcesDir: resources, aoHome, version: "1.2.3" });
		expect(second.command).toBe(first.command);
		expect(statSync(second.command).mtimeMs).toBe(before);
	});

	it("stages a new folder when the bundled daemon changes and leaves the running one alone", () => {
		const first = stageWindowsDaemon({ resourcesDir: resources, aoHome, version: "1.2.3" });
		writeDaemon("daemon-v2-longer", new Date("2026-02-01T00:00:00Z"));
		const second = stageWindowsDaemon({ resourcesDir: resources, aoHome, version: "1.2.4" });
		expect(second.command).not.toBe(first.command);
		expect(readFileSync(first.command, "utf8")).toBe("daemon-v1");
		expect(readFileSync(second.command, "utf8")).toBe("daemon-v2-longer");
	});

	it("replaces a half-made folder left by a crashed run", () => {
		const first = stageWindowsDaemon({ resourcesDir: resources, aoHome, version: "1.2.3" });
		rmSync(path.join(first.root, ".complete"));
		writeFileSync(first.command, "torn");
		const again = stageWindowsDaemon({ resourcesDir: resources, aoHome, version: "1.2.3" });
		expect(readFileSync(again.command, "utf8")).toBe("daemon-v1");
	});

	it("keeps only the newest builds", () => {
		const commands: string[] = [];
		for (let i = 1; i <= 5; i++) {
			writeDaemon(`daemon-${"x".repeat(i)}`, new Date(2026, 0, i));
			commands.push(stageWindowsDaemon({ resourcesDir: resources, aoHome, version: `1.0.${i}`, keep: 3 }).command);
			// Distinct folder mtimes so "newest" is well defined.
			const folder = path.dirname(path.dirname(commands[i - 1]));
			utimesSync(folder, new Date(2026, 0, i), new Date(2026, 0, i));
		}
		expect(existsSync(commands[4])).toBe(true);
		expect(existsSync(commands[3])).toBe(true);
		expect(existsSync(commands[2])).toBe(true);
		expect(existsSync(commands[0])).toBe(false);
		expect(existsSync(commands[1])).toBe(false);
	});

	it("leaves a build whose daemon still runs completely untouched, marker and extension included", () => {
		const commands: string[] = [];
		for (let i = 1; i <= 4; i++) {
			writeDaemon(`daemon-${"x".repeat(i)}`, new Date(2026, 0, i));
			commands.push(stageWindowsDaemon({ resourcesDir: resources, aoHome, version: `1.0.${i}`, keep: 4 }).command);
			utimesSync(path.dirname(path.dirname(commands[i - 1])), new Date(2026, 0, i), new Date(2026, 0, i));
		}
		const oldest = path.dirname(path.dirname(commands[0]));
		// Build 1 is the oldest, but its daemon is still running (its exe cannot be opened for writing).
		writeDaemon("daemon-xxxxx", new Date(2026, 0, 5));
		stageWindowsDaemon({
			resourcesDir: resources,
			aoHome,
			version: "1.0.5",
			keep: 3,
			exeIsFree: (exe) => exe !== commands[0],
		});
		expect(existsSync(commands[0])).toBe(true);
		expect(existsSync(path.join(oldest, ".complete"))).toBe(true);
		expect(existsSync(path.join(oldest, "browser-extension", "manifest.json"))).toBe(true);
		// The free ones beyond the limit are still removed whole.
		expect(existsSync(path.dirname(path.dirname(commands[1])))).toBe(false);
	});

	it("throws when the bundled daemon is missing so the caller can fall back", () => {
		rmSync(path.join(resources, "daemon"), { recursive: true });
		expect(() => stageWindowsDaemon({ resourcesDir: resources, aoHome, version: "1.2.3" })).toThrow();
	});
});

describe("isOutdatedStagedDaemon", () => {
	const staged = path.join("C:\\ao", "app-bin", "0.16.2-1-1", "daemon", "ao.exe");
	const home = "C:\\ao";

	it("is true for a daemon from an older staged build", () => {
		const old = path.join(home, "app-bin", "0.16.1-1-1", "daemon", "ao.exe");
		expect(isOutdatedStagedDaemon({ runningExecutable: old, stagedCommand: staged, aoHome: home })).toBe(true);
	});

	it("is false for the current build, in any letter case", () => {
		expect(isOutdatedStagedDaemon({ runningExecutable: staged, stagedCommand: staged, aoHome: home })).toBe(false);
		expect(isOutdatedStagedDaemon({ runningExecutable: staged.toUpperCase(), stagedCommand: staged, aoHome: home })).toBe(false);
	});

	it("leaves daemons from anywhere else alone (daily run, install folder, nothing staged)", () => {
		const daily = path.join(home, "daily", "agent-ayoeb", "frontend", "daemon", "dev-1", "ao.exe");
		expect(isOutdatedStagedDaemon({ runningExecutable: daily, stagedCommand: staged, aoHome: home })).toBe(false);
		expect(isOutdatedStagedDaemon({ runningExecutable: "C:\\app\\resources\\daemon\\ao.exe", stagedCommand: staged, aoHome: home })).toBe(false);
		expect(isOutdatedStagedDaemon({ runningExecutable: undefined, stagedCommand: staged, aoHome: home })).toBe(false);
		expect(isOutdatedStagedDaemon({ runningExecutable: staged, stagedCommand: undefined, aoHome: home })).toBe(false);
	});
});

describe("refreshStableCli", () => {
	it("puts a copy of the staged daemon at <AO home>/bin/ao.exe and refreshes it", () => {
		const staged = stageWindowsDaemon({ resourcesDir: resources, aoHome, version: "1.2.3" });
		expect(refreshStableCli({ stagedCommand: staged.command, aoHome })).toBe(true);
		const stable = path.join(aoHome, "bin", "ao.exe");
		expect(readFileSync(stable, "utf8")).toBe("daemon-v1");

		writeDaemon("daemon-v2-longer", new Date("2026-02-01T00:00:00Z"));
		const next = stageWindowsDaemon({ resourcesDir: resources, aoHome, version: "1.2.4" });
		expect(refreshStableCli({ stagedCommand: next.command, aoHome })).toBe(true);
		expect(readFileSync(stable, "utf8")).toBe("daemon-v2-longer");
	});

	it("replaces a stale copy of the same size whose time is older or newer", () => {
		const staged = stageWindowsDaemon({ resourcesDir: resources, aoHome, version: "1.2.3" });
		const stable = path.join(aoHome, "bin", "ao.exe");
		refreshStableCli({ stagedCommand: staged.command, aoHome });
		// Another build of exactly the same size, with an OLDER time than the stale copy.
		writeDaemon("daemon-v2", new Date("2025-06-01T00:00:00Z"));
		const next = stageWindowsDaemon({ resourcesDir: resources, aoHome, version: "1.2.4" });
		utimesSync(stable, new Date("2026-06-01T00:00:00Z"), new Date("2026-06-01T00:00:00Z"));
		expect(refreshStableCli({ stagedCommand: next.command, aoHome })).toBe(true);
		expect(readFileSync(stable, "utf8")).toBe("daemon-v2");
		// Equal to the millisecond (a Date carries no more than that, so allow one of rounding).
		expect(Math.abs(statSync(stable).mtimeMs - statSync(next.command).mtimeMs)).toBeLessThan(2);
	});

	it("reports false instead of throwing when the source is gone", () => {
		expect(refreshStableCli({ stagedCommand: path.join(root, "missing", "ao.exe"), aoHome })).toBe(false);
	});
});
