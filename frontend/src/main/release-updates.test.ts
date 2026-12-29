import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { releaseUpdatesActive, seedUpdateDefaults } from "./release-updates";

describe("releaseUpdatesActive", () => {
	it("is on for the installed Windows app only", () => {
		expect(releaseUpdatesActive({ platform: "win32", isPackaged: true, env: {} })).toBe(true);
		expect(releaseUpdatesActive({ platform: "win32", isPackaged: false, env: {} })).toBe(false);
		expect(releaseUpdatesActive({ platform: "darwin", isPackaged: true, env: {} })).toBe(false);
		expect(releaseUpdatesActive({ platform: "linux", isPackaged: true, env: {} })).toBe(false);
	});

	it("can be switched off with AO_DISABLE_UPDATES", () => {
		expect(releaseUpdatesActive({ platform: "win32", isPackaged: true, env: { AO_DISABLE_UPDATES: "1" } })).toBe(false);
		expect(releaseUpdatesActive({ platform: "win32", isPackaged: true, env: { AO_DISABLE_UPDATES: "0" } })).toBe(true);
	});
});

describe("seedUpdateDefaults", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), "ao-upd-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("turns background download on the first time, with no prompt", async () => {
		expect(await seedUpdateDefaults(dir)).toBe(true);
		const saved = JSON.parse(readFileSync(path.join(dir, "update-settings.json"), "utf8"));
		expect(saved).toMatchObject({ enabled: true, channel: "latest", feature: null });
	});

	it("leaves an existing choice alone", async () => {
		writeFileSync(path.join(dir, "update-settings.json"), JSON.stringify({ enabled: false, channel: "latest" }));
		expect(await seedUpdateDefaults(dir)).toBe(false);
		expect(JSON.parse(readFileSync(path.join(dir, "update-settings.json"), "utf8")).enabled).toBe(false);
	});
});
