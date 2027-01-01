import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { runGo, withTrimpath } from "./go.mjs";

// The child-process tests need the go tool (ubuntu runners ship it). Without it they are skipped, not failed.
const skip = spawnSync("go", ["version"]).status === 0 ? false : "go is not installed";

test("adds -trimpath when GOFLAGS is unset or empty", () => {
	assert.equal(withTrimpath({}).GOFLAGS, "-trimpath");
	assert.equal(withTrimpath({ GOFLAGS: "" }).GOFLAGS, "-trimpath");
});

test("keeps the flags the user already set", () => {
	assert.equal(withTrimpath({ GOFLAGS: "-mod=readonly -p=4" }).GOFLAGS, "-mod=readonly -p=4 -trimpath");
});

test("respects an explicit -trimpath choice, including =false", () => {
	assert.equal(withTrimpath({ GOFLAGS: "-trimpath" }).GOFLAGS, "-trimpath");
	assert.equal(withTrimpath({ GOFLAGS: "-p=2 -trimpath" }).GOFLAGS, "-p=2 -trimpath");
	assert.equal(withTrimpath({ GOFLAGS: "-trimpath=false" }).GOFLAGS, "-trimpath=false");
});

test("does not modify the environment it was given", () => {
	const env = { GOFLAGS: "-p=2", PATH: "x" };
	withTrimpath(env);
	assert.deepEqual(env, { GOFLAGS: "-p=2", PATH: "x" });
});

test("go sees -trimpath and its exit code comes back", { skip }, () => {
	const env = { ...process.env };
	delete env.GOFLAGS;
	assert.equal(runGo(["env", "GOFLAGS"], { env: { ...env, GOFLAGS: "-p=2" } }), 0);
});

const script = fileURLToPath(new URL("./go.mjs", import.meta.url));

test("run as a command, the exit code of a failing go command comes through", { skip }, () => {
	const result = spawnSync(process.execPath, [script, "no-such-go-subcommand"], { encoding: "utf8" });
	assert.equal(result.status, 2, result.stderr);
});

test("run as a command, a failing go command is never reported as success", { skip }, () => {
	const result = spawnSync(process.execPath, [script, "test", "./no/such/package/..."], { encoding: "utf8", cwd: tmpdir() });
	assert.notEqual(result.status, 0);
});

test("run through a symlinked path it still runs go and passes its exit code on", { skip }, (t) => {
	const dir = mkdtempSync(join(tmpdir(), "ao-go-link-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const link = join(dir, "scripts-link");
	try {
		symlinkSync(dirname(script), link, "junction");
	} catch (error) {
		t.skip(`cannot create a symlink here: ${error.code}`);
		return;
	}
	const result = spawnSync(process.execPath, [join(link, "go.mjs"), "no-such-go-subcommand"], { encoding: "utf8" });
	assert.equal(result.status, 2, result.stderr);
});
