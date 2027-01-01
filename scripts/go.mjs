#!/usr/bin/env node
// Runs `go` for local checks with -trimpath added to GOFLAGS.
//
// Without -trimpath, Go puts the absolute source path into every compiled
// package, so the same commit in a second worktree folder is compiled again
// from scratch (Go's build cache keys on the path). Every agent works in its
// own worktree folder, so each check paid for a full rebuild of our own code.
// With -trimpath the cache entries are shared between folders.
//
// Only the environment of the child process changes: `go env -w` and the
// user's own GOFLAGS are never touched (their flags stay, -trimpath is
// appended unless they already set it, either way). Usage, from any folder:
//   node scripts/go.mjs test ./internal/cli/...
//   npm run go -- test ./internal/cli/...     (runs in backend/)
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function withTrimpath(env) {
	const flags = env.GOFLAGS ?? "";
	if (/(^|\s)-trimpath(=|\s|$)/.test(flags)) return { ...env };
	return { ...env, GOFLAGS: flags ? `${flags} -trimpath` : "-trimpath" };
}

export function runGo(args, { env = process.env, cwd = process.cwd() } = {}) {
	const result = spawnSync("go", args, { cwd, env: withTrimpath(env), stdio: "inherit" });
	if (result.error) {
		console.error(`go: ${result.error.message}`);
		return 127;
	}
	return result.status ?? 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	process.exit(runGo(process.argv.slice(2)));
}
