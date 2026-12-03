// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const source = ts.createSourceFile("main.ts", readFileSync(new URL("../main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const daemonEnvSource = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "daemonEnv")!.getText(source);
const daemonEnv = ts.transpileModule(daemonEnvSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

describe("daemon spawn environment on Windows", () => {
	// The daily launcher names AO's own Go build cache here; `ao disk clean` trims nothing without it.
	it("passes the launcher's AO_GOCACHE on to the daemon", () => {
		const context = vm.createContext({
			process: { env: { AO_GOCACHE: "C:\\ao\\tools\\gocache" }, platform: "win32" },
			path, keepDaemonAlive: () => true, stagedBundledTmuxBinary: null, desktopDataDir: "C:\\ao\\data",
			appRunId: "test-app", app: { isPackaged: false, getAppPath: () => "C:\\ao\\app" },
			devAcpRuntimeDir: () => "C:\\ao\\acp", isDev: false, telemetryOverrides: () => ({}), cachedShellEnv: null,
		});
		const env = vm.runInContext(`${daemonEnv}\ndaemonEnv()`, context) as Record<string, string>;
		expect(env.AO_GOCACHE).toBe("C:\\ao\\tools\\gocache");
	});
});
