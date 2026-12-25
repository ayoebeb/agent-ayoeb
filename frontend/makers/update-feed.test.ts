import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildAppUpdateYml, DEFAULT_RELEASE_REPO, parseReleaseRepo, UPDATER_CACHE_DIR_NAME } from "./update-feed";

const frontend = path.resolve(__dirname, "..");
const repoRoot = path.resolve(frontend, "..");

// Every way the previous maker's update feed or release host can be spelled:
// its GitHub organisations and repository names, the folder its updater caches
// installers in, and its hosted endpoints. Files that carry a build's update
// address must not mention any of them.
const PREVIOUS_MAKER_ADDRESS =
	/github\.com\/(OrchestratorInc|aoagents|Untrivial-ai|AgentWrapper|ComposioHQ)\b|\b(OrchestratorInc|Untrivial-ai|AgentWrapper|ComposioHQ)\/agent-orchestrator|agent-orchestrator-updater|\buseao\.dev\b|\bowner:\s*(OrchestratorInc|Untrivial-ai|AgentWrapper|ComposioHQ)\b/i;

function read(relative: string): string {
	return readFileSync(path.join(repoRoot, relative), "utf8");
}

describe("the baked update feed", () => {
	it("points at the owner's own repository by default", () => {
		expect(DEFAULT_RELEASE_REPO).toBe("ayoebeb/agent-ayoeb");
		const yml = buildAppUpdateYml(undefined);
		expect(yml).toBe(
			["provider: github", "owner: ayoebeb", "repo: agent-ayoeb", `updaterCacheDirName: ${UPDATER_CACHE_DIR_NAME}`, ""].join("\n"),
		);
		expect(yml).not.toMatch(PREVIOUS_MAKER_ADDRESS);
	});

	it("takes the repository a CI run builds in, and falls back to the default when it is malformed", () => {
		expect(parseReleaseRepo("someone/fork")).toEqual({ owner: "someone", name: "fork" });
		expect(buildAppUpdateYml("someone/fork")).toContain("owner: someone\nrepo: fork\n");
		for (const bad of ["", "no-slash", "/missing-owner", "missing-name/"]) {
			expect(buildAppUpdateYml(bad)).toContain("owner: ayoebeb\nrepo: agent-ayoeb\n");
		}
	});

	it("caches downloads in a folder of its own, not the previous maker's", () => {
		expect(UPDATER_CACHE_DIR_NAME).toBe("ayo-updater");
		expect(UPDATER_CACHE_DIR_NAME).not.toMatch(/agent-orchestrator/i);
	});
});

describe("no update address of the previous maker is left", () => {
	// Everything that decides where a build looks for updates or where it is published.
	const filesThatCarryAnAddress = [
		"frontend/forge.config.ts",
		"frontend/package.json",
		"frontend/makers/maker-nsis.ts",
		"frontend/makers/maker-appimage.ts",
		"frontend/makers/maker-dmg.ts",
		"frontend/makers/update-feed.ts",
		"frontend/src/main/auto-updater.ts",
		"frontend/src/main/feature-builds.ts",
		"frontend/src/main/daily-update.ts",
		"frontend/src/main/update-settings.ts",
		"frontend/assets/windows/installer.nsh",
		".github/workflows/windows-installer.yml",
		// check-switch.ps1 is left out on purpose: it only looks (read-only) for the download folder the previous
		// maker's updater left on the machine, and never talks to any address.
	];

	it.each(filesThatCarryAnAddress)("%s", (file) => {
		if (!existsSync(path.join(repoRoot, file))) return;
		const text = read(file);
		expect(text.match(PREVIOUS_MAKER_ADDRESS)?.[0]).toBeUndefined();
	});

	it("also holds for every other file in frontend/src/main that is not a test", () => {
		const dir = path.join(frontend, "src", "main");
		// remotes-main.ts names the previous maker's tunnel domain on purpose, to keep
		// its addresses OUT of the saved remote machines; it is not an update address.
		const allowed = new Set(["remotes-main.ts"]);
		const offenders = readdirSync(dir)
			.filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !allowed.has(name))
			.filter((name) => PREVIOUS_MAKER_ADDRESS.test(readFileSync(path.join(dir, name), "utf8")));
		expect(offenders).toEqual([]);
	});

	it("the updater builds every address from the owner/repo of the baked file", () => {
		const updater = read("frontend/src/main/auto-updater.ts");
		// Every URL in the updater is GitHub's, with the owner and repo filled in at
		// run time from app-update.yml (never a literal organisation or repository).
		const urls = updater.match(/https?:\/\/[^\s"'`)]+/g) ?? [];
		expect(urls.length).toBeGreaterThan(0);
		for (const url of urls) {
			expect(url).toMatch(/^https:\/\/(api\.)?github\.com\/(repos\/)?\$\{(coordinates\.)?owner\}\/\$\{(coordinates\.)?repo\}\//);
		}
	});
});

describe("the Windows installer workflow is written but off, and publishes nothing", () => {
	const workflow = read(".github/workflows/windows-installer.yml");
	// Comments explain the intent; only the actual YAML is judged.
	const yaml = workflow.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");

	it("builds only while a repository variable is switched on, which is not set", () => {
		expect(yaml).toContain("if: ${{ vars.WINDOWS_INSTALLER_BUILD == 'true' }}");
		// Every job carries the gate.
		const jobs = yaml.slice(yaml.indexOf("\njobs:")).match(/^ {2}[\w-]+:\s*$/gm) ?? [];
		expect(jobs.length).toBe(1);
		expect((yaml.match(/WINDOWS_INSTALLER_BUILD/g) ?? []).length).toBe(jobs.length);
	});

	it("publishes nothing: no release, tag, publish command, secret or write permission", () => {
		expect(yaml).not.toMatch(/electron-forge publish|npm run publish|gh release|action-gh-release|git tag|git push|create-release/i);
		expect(yaml).not.toMatch(/\bsecrets\./);
		expect(yaml).toMatch(/permissions:\s*\n\s+contents: read\b/);
		expect(yaml).not.toMatch(/contents:\s*write|packages:\s*write|id-token:\s*write/);
	});

	it("bakes the update feed from the repository it runs in and uploads only a run artifact", () => {
		expect(yaml).toContain("AO_RELEASE_REPO: ${{ github.repository }}");
		expect(yaml).toContain("actions/upload-artifact@v4");
		expect(yaml).toMatch(/retention-days:\s*7\b/);
	});
});

describe("the Windows installer settings that protect the owner's data", () => {
	const forge = read("frontend/forge.config.ts");

	it("never deletes app data when uninstalling", () => {
		expect(forge).toMatch(/deleteAppDataOnUninstall:\s*false/);
	});

	it("does not nest the app inside the previous install folder", () => {
		expect(forge).toMatch(/allowToChangeInstallationDirectory:\s*false/);
	});

	it("keeps the identity that makes an install an upgrade of the old app, and the installer name", () => {
		expect(forge).toContain('appId: "dev.agent-orchestrator.desktop"');
		expect(forge).toContain('artifactName: "Ayo Setup ${version}.${ext}"');
	});

	it("only the Start menu link script touches shortcuts, and nothing in it names the AO home", () => {
		const nsh = read("frontend/assets/windows/installer.nsh");
		expect(nsh).toContain("CreateShortCut");
		// Code lines only: the explanatory comment may say where nothing is deleted.
		const code = nsh.split("\n").filter((line) => !line.trim().startsWith(";")).join("\n");
		expect(code).not.toMatch(/RMDir|Delete\b|\.ao\b/i);
	});
});
