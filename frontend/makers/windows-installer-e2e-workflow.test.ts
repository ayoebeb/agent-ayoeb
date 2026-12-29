import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The installer end-to-end test installs and uninstalls Ayo for real. These tests pin
// that it only ever runs on a throwaway GitHub runner, stays under its time limit, and
// covers the six steps, so a later edit cannot quietly turn it into something else.

const repoRoot = path.resolve(__dirname, "..", "..");
const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");
const workflow = read(".github/workflows/windows-installer-e2e.yml");
const yaml = workflow.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
const script = read("scripts/windows-installer/e2e/run.ps1");

function job(name: string): string {
	const start = yaml.search(new RegExp(`^  ${name}:\\s*$`, "m"));
	expect(start, `job ${name} exists`).toBeGreaterThan(-1);
	const rest = yaml.slice(start + 1);
	const next = rest.search(/^ {2}[\w-]+:\s*$/m);
	return next === -1 ? rest : rest.slice(0, next);
}

describe("when the end-to-end workflow runs", () => {
	it("on a pull request that touches the installer, the main process or the daemon", () => {
		const on = yaml.slice(yaml.indexOf("\non:"), yaml.indexOf("\npermissions:"));
		expect(on).toMatch(/pull_request:/);
		expect(on).not.toMatch(/pull_request_target|push:|schedule:/);
		for (const needle of [
			"frontend/src/main.ts",
			"frontend/src/main/**",
			"frontend/forge.config.ts",
			"frontend/makers/**",
			"frontend/assets/windows/**",
			"backend/cmd/**",
			"backend/internal/daemon/**",
			"scripts/windows-installer/**",
		]) {
			expect(on).toContain(`"${needle}"`);
		}
		// Not the renderer: a change there cannot affect install, update or the daemon.
		expect(on).not.toContain("frontend/src/renderer");
	});

	it("with no write permission and no secret, on a runner it throws away", () => {
		expect(yaml).toMatch(/^permissions:\n\s+contents: read\s*$/m);
		expect(yaml).not.toMatch(/contents:\s*write|id-token|packages:\s*write|\bsecrets\./);
		expect(job("e2e")).toContain("runs-on: windows-latest");
	});

	it("is capped at 30 minutes", () => {
		const minutes = Number(/timeout-minutes:\s*(\d+)/.exec(job("e2e"))![1]);
		expect(minutes).toBeLessThanOrEqual(30);
	});

	it("uploads its logs and screenshots whatever the outcome", () => {
		expect(job("e2e")).toMatch(/if: \$\{\{ always\(\) \}\}/);
		expect(job("e2e")).toContain("path: e2e-out");
	});
});

describe("what it builds", () => {
	it("an old build stamped 0.15.3 with the previous product name, Ayo 0.16.1, and a higher 0.16.2", () => {
		const build = job("build");
		expect(build).toContain('version: "0.15.3"');
		expect(build).toContain('product: "Orchestrator.inc"');
		expect(build).toContain('version: "0.16.1"');
		expect(build).toContain('version: "0.16.2"');
		expect(build).toContain("AO_E2E_LEGACY_PRODUCT: ${{ matrix.product }}");
		expect(read("frontend/forge.config.ts")).toContain("process.env.AO_E2E_LEGACY_PRODUCT?.trim() || WINDOWS_DISPLAY_NAME");
	});
});

describe("the installer", () => {
	it("always installs for the current user, so an update never stops on the all-users question", () => {
		// Found by the end-to-end run: the update installer waited on "Who should this be installed for?".
		const nsh = read("frontend/assets/windows/installer.nsh");
		expect(nsh).toMatch(/!macro customInstallMode\s+StrCpy \$isForceCurrentInstall "1"\s+!macroend/);
	});
});
describe("the script", () => {
	it("refuses to run anywhere but GitHub Actions unless told the machine is throwaway", () => {
		expect(script).toMatch(/GITHUB_ACTIONS -ne 'true' -and -not \$ThrowawayMachine/);
	});

	it("has the six steps, each printing PASS or FAIL", () => {
		for (const step of [
			"1 install the old build, fill ~/.ao, upgrade in place",
			"2 start Ayo on the invented data",
			"3 a long session survives closing the window",
			"4 a real update through the updater, installed on the click",
			"5 --daemon-only without a window, then a normal start, then minimized",
			"6 uninstall removes the program and leaves ~/.ao whole",
		]) {
			expect(script).toContain(`Step '${step}'`);
		}
		expect(script).toContain("PASS     $Name");
		expect(script).toContain("FAIL     $Name");
	});

	it("keeps a screenshot and the state of ~/.ao when a step fails", () => {
		expect(script).toContain("Save-Evidence");
		expect(script).toContain("CopyFromScreen");
	});

	it("checks the facts the owner asked for", () => {
		for (const needle of [
			"not nested inside the old folder",
			"Start menu link exists",
			"runs from ~/.ao/app-bin",
			"/m/ serves the phone app",
			"lives on after the window is closed",
			"asks first",
			"the daemon is now the new build",
			"--daemon-only opened no window",
			"--start-minimized opens the window minimized",
			"no file of ~/.ao was changed",
		]) {
			expect(script.toLowerCase()).toContain(needle.toLowerCase().replace("asks first", "it asks first"));
		}
	});
});

describe("the switch script test", () => {
	const switchTest = read("scripts/windows-installer/e2e/switch.ps1");
	const switchScript = read("scripts/windows-installer/switch-to-installed.ps1");
	const switchJob = job("switch");

	it("runs in its own job, on a runner it throws away, within 30 minutes", () => {
		expect(switchJob).toContain("runs-on: windows-latest");
		expect(Number(/timeout-minutes:\s*(\d+)/.exec(switchJob)![1])).toBeLessThanOrEqual(30);
		expect(switchJob).toContain("switch.ps1");
		expect(switchJob).toMatch(/if: \$\{\{ always\(\) \}\}/);
	});

	it("refuses to run anywhere but GitHub Actions", () => {
		expect(switchTest).toMatch(/GITHUB_ACTIONS -ne 'true'\) \{ throw/);
	});

	it("covers a wrong checksum, a refused permission, a forced failure, success and the way back", () => {
		for (const needle of ["'A: a wrong sha256", "'A2: a sha256.txt that arrives as bytes", "'B: a refused permission", "'B2: a failure before the stop", "'B3: a session still busy","'C: a forced failure goes back by itself", "'D: the switch succeeds", "'D2: -SwitchBack with a busy session","'E: -SwitchBack"]) {
			expect(switchTest).toContain(needle);
		}
		expect(switchTest).toContain("RefusePermission");
		expect(switchTest).toContain("FailVerification");
	});

	it("checks that the same sessions and the same session processes survive", () => {
		expect(switchTest).toContain("the very same session processes");
		expect(switchTest).toContain("~/.ao/data and the sentinel files did not change");
	});

	it("keeps the fault switch out of reach outside GitHub Actions", () => {
		expect(switchScript).toMatch(/\$TestFault -ne 'None' -and \$env:GITHUB_ACTIONS -ne 'true'\) \{ throw/);
	});

	it("reuses the daily helpers instead of copying them", () => {
		expect(switchScript).toContain("daily-ao-common.ps1");
		for (const fn of ["Stop-DaemonGracefully", "Save-SessionSnapshot", "Confirm-SessionsSurvived", "Invoke-TaskOps", "Get-CurrentDaemon", "Enable-DailyCliPath"]) {
			expect(switchScript).toContain(fn);
			expect(switchScript).not.toMatch(new RegExp(`^\\s*function ${fn}\\b`, "m"));
		}
	});

	it("never stops agents, never touches the data folder and never deletes recursively", () => {
		const code = switchScript.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
		expect(code).not.toMatch(/\bao(\.exe)?['"]?\s+stop\b|\$ao\s+stop|'stop'/);
		expect(code).not.toMatch(/Remove-Item[^\n]*-Recurse|-Recurse[^\n]*Remove-Item/);
		expect(code).not.toMatch(/Stop-Process\b/);
		expect(code).not.toMatch(/\bDataDir\b/);
	});
});
