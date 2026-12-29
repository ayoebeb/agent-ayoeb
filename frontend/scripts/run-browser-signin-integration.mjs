import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "vite";

// Bundles src/main/browser-signin.integration.ts and runs it in real
// Electron. All files go to a fresh folder in the system temp directory, never
// to the real data folder or to the system key store.
const require = createRequire(import.meta.url);
const electron = require("electron");
const frontendRoot = path.resolve(import.meta.dirname, "..");
const workDirectory = await mkdtemp(path.join(os.tmpdir(), "ao-browser-signin-"));
const entry = path.join(frontendRoot, "src", "main", "browser-signin.integration.ts");

async function terminateProcessTree(child) {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
	if (process.platform === "win32") {
		await new Promise((resolve) => {
			const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
				stdio: "ignore",
				windowsHide: true,
			});
			const timeout = setTimeout(() => {
				killer.kill("SIGKILL");
				child.kill("SIGKILL");
				resolve();
			}, 5_000);
			const finish = () => {
				clearTimeout(timeout);
				resolve();
			};
			killer.once("error", () => {
				child.kill("SIGKILL");
				finish();
			});
			killer.once("exit", finish);
		});
		return;
	}
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
}

try {
	const bundleDirectory = path.join(workDirectory, "bundle");
	await build({
		configFile: false,
		logLevel: "error",
		ssr: { noExternal: ["ws", "jsqr", "qrcode-generator"] },
		build: {
			emptyOutDir: true,
			outDir: bundleDirectory,
			ssr: entry,
			target: "node20",
			rollupOptions: {
				external: ["electron"],
				output: { entryFileNames: "browser-signin-integration.cjs", format: "cjs" },
			},
		},
	});

	const work = path.join(workDirectory, "work");
	await mkdir(work);
	const bundle = path.join(bundleDirectory, "browser-signin-integration.cjs");
	const command = process.platform === "linux" ? "xvfb-run" : electron;
	const args = [
		...(process.platform === "linux" ? ["-a", electron, "--no-sandbox", "--disable-gpu"] : []),
		bundle,
	];
	await new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: frontendRoot,
			detached: process.platform !== "win32",
			env: { ...process.env, AO_BROWSER_SIGNIN_WORK_DIR: work },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let settled = false;
		let resultReceived = false;
		let stdoutBuffer = "";
		const finish = (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			if (error) reject(error);
			else resolve();
		};
		const timeout = setTimeout(async () => {
			await terminateProcessTree(child);
			finish(new Error("browser sign-in integration timed out"));
		}, 480_000);
		child.once("error", finish);
		child.stdout.setEncoding("utf8");
		child.stderr.pipe(process.stderr);
		child.stdout.on("data", (chunk) => {
			stdoutBuffer += chunk;
			const lines = stdoutBuffer.split(/\r?\n/);
			stdoutBuffer = lines.pop() ?? "";
			for (const line of lines) {
				const match = /^AO_BROWSER_SIGNIN_RESULT:(\d+)$/.exec(line);
				if (!match) {
					process.stdout.write(`${line}\n`);
					continue;
				}
				if (resultReceived) continue;
				resultReceived = true;
				const resultCode = Number(match[1]);
				void terminateProcessTree(child).then(() => {
					if (resultCode === 0) finish();
					else finish(new Error(`browser sign-in integration reported ${resultCode}`));
				});
			}
		});
		child.once("exit", (code, signal) => {
			if (resultReceived) return;
			finish(new Error(`browser sign-in integration exited with ${code ?? signal}`));
		});
	});
} finally {
	await rm(workDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
