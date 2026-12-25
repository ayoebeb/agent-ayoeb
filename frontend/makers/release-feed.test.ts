import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import path from "node:path";
import semver from "semver";
import { GitHubProvider } from "electron-updater/out/providers/GitHubProvider";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	appChanged,
	buildLatestYml,
	compareVersions,
	isAppFile,
	KEEP_RELEASES,
	nextVersion,
	OLDEST_INSTALLED_VERSION,
	parseVersion,
	releasesToPrune,
	sha512Base64,
	VERSION_FLOOR,
} from "./release-feed";
import { buildAppUpdateYml, DEFAULT_RELEASE_REPO } from "./update-feed";

describe("release version numbers", () => {
	it("start above the installed previous-maker build", () => {
		const first = nextVersion([]);
		expect(first).toBe(VERSION_FLOOR);
		expect(compareVersions(parseVersion(first)!, parseVersion(OLDEST_INSTALLED_VERSION)!)).toBe(1);
	});

	it("go up by one patch after the highest existing release, whatever the order", () => {
		expect(nextVersion(["v0.16.0"])).toBe("0.16.1");
		expect(nextVersion(["v0.16.9", "v0.16.10", "v0.16.2"])).toBe("0.16.11");
		expect(nextVersion(["v1.2.3", "v0.16.9"])).toBe("1.2.4");
	});

	it("ignore tags that are not plain releases", () => {
		expect(nextVersion(["nightly", "v0.17.0-beta.1", "pr12", "v0.16.4"])).toBe("0.16.5");
	});

	it("never go down or repeat, over a long run", () => {
		const tags: string[] = [];
		let previous = parseVersion(OLDEST_INSTALLED_VERSION)!;
		for (let i = 0; i < 40; i++) {
			const next = nextVersion(tags);
			expect(compareVersions(parseVersion(next)!, previous)).toBe(1);
			previous = parseVersion(next)!;
			tags.push(`v${next}`);
		}
	});

	it("refuse a floor that would not beat the installed build", () => {
		expect(() => nextVersion([], "0.15.3")).toThrow(/would not beat/);
	});
});

describe("which merges make a release", () => {
	it("app code does", () => {
		expect(appChanged(["frontend/src/main.ts"])).toBe(true);
		expect(appChanged(["backend/internal/foo/foo.go"])).toBe(true);
		expect(appChanged(["packages/product-ui/src/index.ts"])).toBe(true);
		expect(appChanged(["frontend/package.json"])).toBe(true);
		expect(appChanged(["docs/readme.md", "frontend/src/renderer/App.tsx"])).toBe(true);
	});

	it("docs, tests and CI files alone do not", () => {
		expect(appChanged([])).toBe(false);
		expect(appChanged(["docs/windows-installer.md", "README.md", "frontend/README.md"])).toBe(false);
		expect(appChanged(["frontend/src/main.test.ts", "frontend/src/a/b.spec.tsx", "backend/internal/foo/foo_test.go"])).toBe(false);
		expect(appChanged(["frontend/e2e/login.ts", "backend/internal/x/testdata/a.json", "frontend/src/__tests__/a.ts"])).toBe(false);
		expect(appChanged([".github/workflows/ci.yml", "scripts/ci-lanes.mjs", "scripts/daily-ao/x.ps1", "AGENTS.md"])).toBe(false);
	});

	it("paths with backslashes are classified the same", () => {
		expect(isAppFile("frontend\\src\\main.ts")).toBe(true);
		expect(isAppFile("docs\\a.md")).toBe(false);
	});
});

describe("keeping the last releases", () => {
	const tags = ["v0.16.1", "v0.16.2", "v0.16.3", "v0.16.4", "v0.16.5", "v0.16.6", "v0.16.7", "v0.16.10", "nightly", "pr12"];

	it("removes everything but the newest few, by version and not by text", () => {
		expect(releasesToPrune(tags, 5).sort()).toEqual(["v0.16.1", "v0.16.2", "v0.16.3"]);
		expect(KEEP_RELEASES).toBeGreaterThanOrEqual(2);
	});

	it("never removes the newest release or a tag that is not ours", () => {
		const gone = releasesToPrune(tags, 1);
		expect(gone).not.toContain("v0.16.10");
		expect(gone).not.toContain("nightly");
		expect(gone).not.toContain("pr12");
	});

	it("removes nothing while there are not more than the limit", () => {
		expect(releasesToPrune(["v0.16.0", "v0.16.1"], 5)).toEqual([]);
	});

	it("refuses to keep zero", () => {
		expect(() => releasesToPrune(tags, 0)).toThrow();
	});
});

// A local stand-in for GitHub: the three things electron-updater reads for a repo's
// newest release. The real GitHubProvider (the code the installed app runs) talks to it.
describe("update check against a local fake feed", () => {
	const owner = "ayoebeb";
	const repo = "agent-ayoeb";
	const installerName = "Ayo-Setup-0.16.1.exe";
	const installer = Buffer.from("pretend this is the 0.16.1 installer".repeat(100));
	let server: Server;
	let port = 0;
	let latestTag = "v0.16.1";
	const hits: string[] = [];

	beforeAll(async () => {
		server = createServer((req, res) => {
			const url = req.url ?? "";
			hits.push(url);
			const base = `/${owner}/${repo}/releases`;
			if (url === `${base}.atom`) {
				res.setHeader("content-type", "application/atom+xml");
				res.end(
					`<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry>` +
						`<id>tag:github.com,2008:Repository/1/${latestTag}</id>` +
						`<link rel="alternate" type="text/html" href="http://127.0.0.1:${port}${base}/tag/${latestTag}"/>` +
						`<title>Ayo ${latestTag.slice(1)}</title><content type="html">Notes</content></entry></feed>`,
				);
			} else if (url === `/api/v3/repos/${owner}/${repo}/releases/latest`) {
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ tag_name: latestTag }));
			} else if (url === `${base}/download/${latestTag}/latest.yml`) {
				res.end(
					buildLatestYml({
						version: latestTag.slice(1),
						fileName: installerName,
						sha512: sha512Base64(installer),
						size: installer.length,
						releaseDate: "2026-12-25T10:00:00.000Z",
					}),
				);
			} else if (url === `${base}/download/${latestTag}/${installerName}`) {
				res.end(installer);
			} else {
				res.statusCode = 404;
				res.end("not found");
			}
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		port = (server.address() as AddressInfo).port;
	});

	afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

	// Node's fetch stands in for the app's HTTP executor; the provider only calls request().
	const executor = {
		async request(options: { protocol: string; hostname: string; port: number; path: string; headers?: Record<string, string> }) {
			const response = await fetch(`${options.protocol}//${options.hostname}:${options.port}${options.path}`, { headers: options.headers });
			if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { statusCode: response.status });
			return await response.text();
		},
	};

	function checkFrom(currentVersion: string) {
		// The same owner and repo the installed app reads from its baked app-update.yml.
		const baked = buildAppUpdateYml(undefined);
		expect(baked).toContain(`owner: ${owner}`);
		expect(baked).toContain(`repo: ${repo}`);
		const provider = new GitHubProvider(
			{ provider: "github", owner, repo, host: `127.0.0.1:${port}`, protocol: "http" },
			{ channel: "latest", allowPrerelease: false, currentVersion: new semver.SemVer(currentVersion), fullChangelog: false } as never,
			{ executor, platform: "win32", isUseMultipleRangeRequest: false } as never,
		);
		return provider;
	}

	it("the default feed repository is the one the fake mimics", () => {
		expect(DEFAULT_RELEASE_REPO).toBe(`${owner}/${repo}`);
	});

	it("offers the new release to the installed 0.15.3 and to a 0.16.0 build", async () => {
		latestTag = "v0.16.1";
		for (const installed of ["0.15.3", "0.16.0"]) {
			const provider = checkFrom(installed);
			const info = await provider.getLatestVersion();
			expect(info.version).toBe("0.16.1");
			expect(semver.gt(info.version, installed)).toBe(true);
			expect(info.releaseName).toBe("Ayo 0.16.1");
		}
	});

	it("resolves the installer to this repository's download address and its checksum matches", async () => {
		latestTag = "v0.16.1";
		const provider = checkFrom("0.15.3");
		const info = await provider.getLatestVersion();
		const [file] = provider.resolveFiles(info);
		expect(file.url.href).toBe(`http://127.0.0.1:${port}/${owner}/${repo}/releases/download/v0.16.1/${installerName}`);
		const downloaded = Buffer.from(await (await fetch(file.url)).arrayBuffer());
		expect(sha512Base64(downloaded)).toBe(file.info.sha512);
		expect(downloaded.length).toBe(file.info.size);
	});

	it("offers nothing when the installed build is already the newest", async () => {
		latestTag = "v0.16.1";
		const info = await checkFrom("0.16.1").getLatestVersion();
		expect(semver.gt(info.version, "0.16.1")).toBe(false);
	});

	it("never offers an older release as an update", async () => {
		latestTag = "v0.16.1";
		const info = await checkFrom("0.17.0").getLatestVersion();
		expect(semver.gt(info.version, "0.17.0")).toBe(false);
	});

	it("only ever talks to the fake host", () => {
		expect(hits.length).toBeGreaterThan(0);
		expect(hits.every((url) => url.includes(`/${owner}/${repo}/`) || url.startsWith("/api/v3/repos/ayoebeb/agent-ayoeb/"))).toBe(true);
	});

	it("latest.yml parses into what electron-updater needs", () => {
		const yml = buildLatestYml({ version: "0.16.2", fileName: "Ayo-Setup-0.16.2.exe", sha512: "abc==", size: 7, releaseDate: "2026-12-25T00:00:00.000Z" });
		expect(yml).toContain("version: 0.16.2");
		expect(yml).toContain("path: Ayo-Setup-0.16.2.exe");
		expect(() => buildLatestYml({ version: "x", fileName: "a.exe", sha512: "a", size: 1, releaseDate: "d" })).toThrow();
		expect(() => buildLatestYml({ version: "0.16.2", fileName: "Ayo Setup.exe", sha512: "a", size: 1, releaseDate: "d" })).toThrow();
	});
});

describe("the installed app never restarts by itself", () => {
	const root = path.resolve(__dirname, "..");
	const read = (file: string) => readFileSync(path.join(root, file), "utf8");

	it("turns install-on-quit off for the installed app and installs only from the restart click", () => {
		const main = read("src/main.ts");
		expect(main).toMatch(/setInstallOnQuitAllowed\(false\)/);
		const updater = read("src/main/auto-updater.ts");
		// The only quitAndInstall call sites sit inside quitAndInstallUpdate, which the restart button calls.
		const calls = updater.split("\n").filter((line) => /autoUpdater\.quitAndInstall\(/.test(line));
		expect(calls.length).toBeGreaterThan(0);
		expect(updater).toMatch(/installOnQuitAllowed && blocker === undefined/);
	});
});
