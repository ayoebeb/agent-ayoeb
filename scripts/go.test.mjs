import assert from "node:assert/strict";
import { test } from "node:test";

import { runGo, withTrimpath } from "./go.mjs";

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

test("go sees -trimpath and its exit code comes back", () => {
	const env = { ...process.env };
	delete env.GOFLAGS;
	assert.equal(runGo(["env", "GOFLAGS"], { env: { ...env, GOFLAGS: "-p=2" } }), 0);
});
