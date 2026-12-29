import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The release workflow is written but switched off behind one repository variable.
// These tests pin what it may and may not do, so a later edit cannot quietly widen it.

const repoRoot = path.resolve(__dirname, "..", "..");
const raw = readFileSync(path.join(repoRoot, ".github/workflows/windows-installer.yml"), "utf8");
// Comments explain the intent; only the actual YAML is judged.
const yaml = raw.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");

function job(name: string): string {
	const start = yaml.search(new RegExp(`^  ${name}:\\s*$`, "m"));
	expect(start, `job ${name} exists`).toBeGreaterThan(-1);
	const rest = yaml.slice(start + 1);
	const next = rest.search(/^ {2}[\w-]+:\s*$/m);
	return next === -1 ? rest : rest.slice(0, next);
}

describe("when it runs", () => {
	it("only after the CI run of a push to main, and only if that run passed", () => {
		const on = yaml.slice(yaml.indexOf("\non:"), yaml.indexOf("\npermissions:"));
		expect(on).toMatch(/workflow_run:\s*\n\s+workflows: \[CI\]\s*\n\s+types: \[completed\]\s*\n\s+branches: \[main\]/);
		expect(on).not.toMatch(/\b(push|pull_request|pull_request_target|schedule|workflow_dispatch):/);
		const plan = job("plan");
		expect(plan).toContain("github.event.workflow_run.conclusion == 'success'");
		expect(plan).toContain("github.event.workflow_run.event == 'push'");
		expect(plan).toContain("github.event.workflow_run.head_branch == 'main'");
	});

	it("is off until one repository variable is switched on, and nothing else can start a job", () => {
		expect((yaml.match(/WINDOWS_INSTALLER_BUILD/g) ?? []).length).toBe(1);
		expect(job("plan")).toContain("vars.WINDOWS_INSTALLER_BUILD == 'true'");
		for (const name of ["build", "release"]) {
			expect(job(name)).toMatch(/needs: \[?plan/);
			expect(job(name)).toContain("needs.plan.outputs.release == 'true'");
		}
		const jobNames = yaml.slice(yaml.indexOf("\njobs:")).match(/^ {2}[\w-]+:\s*$/gm) ?? [];
		expect(jobNames.map((n) => n.trim())).toEqual(["plan:", "build:", "release:"]);
	});

	it("only when the app itself changed, at the tip of main", () => {
		const plan = job("plan");
		expect(plan).toContain("release-feed.ts app-changed");
		expect(plan).toContain("release-feed.ts next-version");
		expect(plan).toMatch(/commits\/main/);
	});
});

describe("least permissions, no secrets", () => {
	it("grants nothing by default and write access to the release job only", () => {
		expect(yaml).toMatch(/^permissions: \{\}\s*$/m);
		expect(job("plan")).toMatch(/permissions:\s*\n\s+contents: read\b/);
		expect(job("build")).toMatch(/permissions:\s*\n\s+contents: read\b/);
		expect(job("release")).toMatch(/permissions:\s*\n(\s+#.*\n)*\s+contents: write\b/);
		expect((yaml.match(/contents:\s*write/g) ?? []).length).toBe(1);
		expect(yaml).not.toMatch(/packages:\s*write|id-token:\s*write|actions:\s*write|pull-requests:\s*write/);
	});

	it("uses no repository secret, and the build job never sees any token", () => {
		expect(yaml).not.toMatch(/\bsecrets\./);
		expect(yaml).not.toMatch(/pull_request_target/);
		const build = job("build");
		expect(build).not.toMatch(/GH_TOKEN|github\.token|GITHUB_TOKEN/);
		expect(build).not.toMatch(/VITE_WORKOS_CLIENT_ID/);
		// Checkouts never leave a token in the repository's git config.
		const checkouts = yaml.match(/uses: actions\/checkout@v4[^\n]*\n(\s+with:\n(?:\s+[\w-]+: .*\n)+)?/g) ?? [];
		expect(checkouts.length).toBe(3);
		for (const checkout of checkouts) expect(checkout).toContain("persist-credentials: false");
	});

	it("scans the packaged app for token patterns before anything is published", () => {
		expect(job("build")).toMatch(/gh\[pousr\]_/);
		expect(job("build")).toMatch(/github_pat_/);
	});
});

describe("what a release is", () => {
	const release = job("release");

	it("a hidden draft that becomes public only after every file is uploaded", () => {
		expect(release).toContain("--draft");
		expect(release).toContain("--draft=false --latest");
		expect(release.indexOf("--draft --target")).toBeLessThan(release.indexOf("--draft=false"));
		expect(release).toContain("--target \"$SHA\"");
	});

	it("carries the installer, the update file the app reads, and a checksum", () => {
		expect(release).toContain("Ayo-Setup-$VERSION.exe");
		expect(release).toContain("dist-release/latest.yml");
		expect(release).toContain("dist-release/sha256.txt");
		expect(release).toContain("sha256sum -c sha256.txt");
	});

	it("is a normal release, never a prerelease, so the installed app's default channel sees it", () => {
		expect(release).not.toMatch(/--prerelease|-p\b/);
	});

	it("keeps only the newest few and removes older ones, never touching other tags", () => {
		expect(yaml).toMatch(/KEEP_RELEASES: "\d+"/);
		expect(release).toContain('release-feed.ts prune "$KEEP_RELEASES"');
		expect(release).toContain("gh release delete \"$old\" --cleanup-tag --yes");
		const keep = Number(/KEEP_RELEASES: "(\d+)"/.exec(yaml)![1]);
		expect(keep).toBeGreaterThanOrEqual(3);
	});

	it("takes the version from the plan, so numbers only go up", () => {
		expect(job("build")).toContain('npm pkg set version="$VERSION"');
		expect(job("build")).toContain("needs.plan.outputs.version");
	});
});

describe("the build bakes the owner's own update feed", () => {
	const build = job("build");

	it("from the repository it runs in, and checks it", () => {
		expect(build).toContain("AO_RELEASE_REPO: ${{ github.repository }}");
		expect(build).toContain("app-update.yml bakes");
	});

	it("builds with npm run make, unsigned, without any publish step", () => {
		expect(build).toContain("run: npm run make");
		expect(yaml).not.toMatch(/electron-forge publish|npm run publish|action-gh-release|create-release/i);
	});

	it("the hand-over artifact expires after a day", () => {
		expect(build).toMatch(/retention-days:\s*1\b/);
	});
});

describe("the release text", () => {
	it("comes from the patch-note files, read as a file and never put on a command line", () => {
		const release = job("release");
		expect(release).toContain("release-notes.ts build release-notes.md");
		expect(release).toMatch(/gh release create[\s\S]*--notes-file release-notes\.md/);
		// No inline text for the release body: nothing a note says can reach a shell.
		expect(release).not.toMatch(/--notes\b(?!-)/);
		expect(release).not.toMatch(/--body\b/);
		expect(release).toMatch(/fetch-depth: 0/);
	});

	it("looks only at files added since the previous published release", () => {
		const release = job("release");
		expect(release).toMatch(/git diff --name-only --diff-filter=A "\$last_sha" "\$SHA" -- frontend\/release-notes/);
		expect(release).toContain("select(.isDraft | not)");
	});

	it("never fails the release because of a note, and keeps the commit and run out of the text", () => {
		const release = job("release");
		expect(release).toMatch(/release-notes\.ts build release-notes\.md \|\| \{/);
		expect(release).toContain("Kleine verbeteringen en reparaties.");
		const create = release.slice(release.indexOf("gh release create"));
		expect(create.slice(0, create.indexOf("gh release edit"))).not.toMatch(/\$SHA\b.*notes|built from commit/i);
		expect(release).toMatch(/GITHUB_STEP_SUMMARY/);
		expect(release).toMatch(/Built from commit .*\$SHA.* by workflow run \$GITHUB_RUN_ID/);
	});
});
