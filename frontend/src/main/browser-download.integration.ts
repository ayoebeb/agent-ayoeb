import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { app, BrowserWindow, WebContentsView } from "electron";
import type { AgentBrowserRuntime } from "./agent-browser-runtime";
import { createBrowserDownloadManager } from "./browser-download-manager";
import { createBrowserDownloadSettings } from "./browser-download-settings";
import { createBrowserViewHost } from "./browser-view-host";

// Runs real Chromium downloads through the real download manager and browser
// view host. Everything is local: a test server on loopback, temporary folders
// and a fake shell. It never touches the real Downloads folder or ~/.ao.

function requiredEnvironmentVariable(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

const workRoot = requiredEnvironmentVariable("AO_BROWSER_DOWNLOAD_WORK_DIR");
app.setPath("userData", path.join(workRoot, "user-data"));

type AgentDownload = {
	id: string;
	file: string;
	path: string;
	size: number;
	status: string;
	reason?: string;
	host?: string;
};
type Result = { download?: AgentDownload; downloads?: AgentDownload[]; url?: string };

const CSV_BODY = "id,name\n1,Ada\n2,Grace\n";

async function run(): Promise<void> {
	await app.whenReady();
	const downloadsRoot = path.join(workRoot, "Downloads");
	mkdirSync(downloadsRoot, { recursive: true });
	const hits = { csv: 0, export: 0, exe: 0, broken: 0 };

	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://fixture");
		const send = (status: number, headers: Record<string, string>, body: string) => {
			response.writeHead(status, { ...headers, connection: "close" });
			response.end(body);
		};
		if (url.pathname === "/page") {
			send(200, { "content-type": "text/html; charset=utf-8" }, `<!doctype html><title>Downloads</title>
				<a id="csv" href="/report.csv">report</a>
				<a id="exe" href="/setup.exe">installer</a>
				<a id="broken" href="/broken.bin">broken</a>
				<button id="blob" onclick="
					const blob = new Blob(['a,b\\n1,2\\n'], { type: 'text/csv' });
					const link = document.createElement('a');
					link.href = window.URL.createObjectURL(blob);
					link.download = 'from-script.csv';
					document.body.append(link);
					link.click();
					const done = link.href; setTimeout(() => window.URL.revokeObjectURL(done), 2000);
				">make</button>`);
			return;
		}
		if (url.pathname === "/report.csv" || url.pathname === "/direct.csv") {
			if (url.pathname === "/report.csv") hits.csv += 1;
			send(200, {
				"content-type": "text/csv",
				"content-disposition": `attachment; filename="${url.pathname.slice(1)}"`,
			}, CSV_BODY);
			return;
		}
		if (url.pathname === "/form") {
			// The page sets the cookie that the export needs.
			send(200, {
				"content-type": "text/html; charset=utf-8",
				"set-cookie": "session=ok; Path=/; HttpOnly",
			}, `<!doctype html><title>Form</title>
				<form method="post" action="/export"><input type="hidden" name="token" value="once">
				<button id="post">Export</button></form>`);
			return;
		}
		if (url.pathname === "/export" && request.method === "POST") {
			hits.export += 1;
			// One request only: a second one, like a replay of the link, is refused.
			if (hits.export > 1 || !String(request.headers.cookie).includes("session=ok")) {
				send(403, { "content-type": "text/plain" }, "refused");
				return;
			}
			send(200, {
				"content-type": "text/csv",
				"content-disposition": 'attachment; filename="export.csv"',
			}, CSV_BODY);
			return;
		}
		if (url.pathname === "/setup.exe") {
			hits.exe += 1;
			send(200, {
				"content-type": "application/octet-stream",
				"content-disposition": 'attachment; filename="setup.exe"',
			}, "MZ");
			return;
		}
		if (url.pathname === "/broken.bin") {
			hits.broken += 1;
			response.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-disposition": 'attachment; filename="broken.bin"',
				"content-length": "100000",
			});
			response.write("x".repeat(1_000));
			setTimeout(() => request.socket.destroy(), 100);
			return;
		}
		send(404, { "content-type": "text/plain" }, "not found");
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("test server did not expose a TCP address");
	const base = `http://127.0.0.1:${address.port}`;

	const window = new BrowserWindow({ show: true, width: 800, height: 600 });
	await window.loadURL("data:text/html,<title>AO download integration host</title>");

	const settings = createBrowserDownloadSettings({
		filePath: path.join(workRoot, "browser-download-settings.json"),
		downloadsRoot,
	});
	const shellCalls: string[] = [];
	const manager = createBrowserDownloadManager({
		downloadsDirectory: downloadsRoot,
		historyPath: path.join(workRoot, "browser-downloads.json"),
		shell: {
			openPath: async (file) => { shellCalls.push(`open ${file}`); return ""; },
			showItemInFolder: (file) => { shellCalls.push(`show ${file}`); },
			trashItem: async () => undefined,
		},
		notify: () => undefined,
		settings,
	});

	let lastView: WebContentsView | undefined;
	const TrackedView = function (options: ConstructorParameters<typeof WebContentsView>[0]) {
		lastView = new WebContentsView(options);
		return lastView;
	} as unknown as typeof WebContentsView;
	const contentsFor = (): WebContentsView["webContents"] => {
		if (!lastView) throw new Error("no browser view exists yet");
		return lastView.webContents;
	};

	// A runtime that drives the page with real Chromium, without agent-browser.
	const runtime = {
		runAction: async (_sessionId: string, action: string, args: Record<string, unknown>) => {
			if (action === "open") {
				await contentsFor().loadURL(String(args.url));
				return {};
			}
			if (action === "click") {
				await contentsFor().executeJavaScript(`document.querySelector(${JSON.stringify(args.ref)}).click()`, true);
				return {};
			}
			if (action === "tab-select") return {};
			throw new Error(`unexpected integration action: ${action}`);
		},
		closeSession: async () => undefined,
		dispose: async () => undefined,
	} as unknown as AgentBrowserRuntime;

	const preloadPath = path.join(workRoot, "empty-preload.cjs");
	writeFileSync(preloadPath, "");
	const projects: Record<string, { id: string; name: string }> = {
		"session-a": { id: "project-alpha", name: "Alpha" },
		"session-b": { id: "project-beta", name: "Beta" },
	};
	const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
	const host = createBrowserViewHost({
		mainWindow: {
			contentView: window.contentView,
			getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
		} as never,
		shellWebContents: {
			id: 1, getZoomFactor: () => 1, focus: () => undefined, send: () => undefined, on: () => undefined,
		} as never,
		ipcMain: {
			handle: (channel: string, handler: (...args: unknown[]) => unknown) => ipcHandlers.set(channel, handler),
			on: () => undefined,
			removeHandler: () => undefined,
			off: () => undefined,
		} as never,
		shell: { openExternal: async () => undefined },
		WebContentsView: TrackedView,
		annotatePreloadPath: preloadPath,
		rendererOrigin: "http://127.0.0.1:1",
		agentBrowserRuntime: runtime,
		browserDownloadManager: manager,
		browserDownloadSettings: settings,
		resolveSessionProject: async (sessionId: string) => projects[sessionId],
	});

	const execute = (sessionId: string, action: string, args: Record<string, unknown> = {}) =>
		host.execute(sessionId, action, args) as Promise<Result>;
	const expectError = async (promise: Promise<unknown>, code: string, pattern?: RegExp): Promise<string> => {
		try {
			await promise;
		} catch (error) {
			assert.equal((error as { code?: string }).code, code, `expected ${code}, got ${String(error)}`);
			const message = (error as Error).message;
			if (pattern) assert.match(message, pattern);
			return message;
		}
		throw new Error(`expected ${code}, but the command succeeded`);
	};
	const waitDownload = async (sessionId: string): Promise<AgentDownload> => {
		const result = await execute(sessionId, "wait", { download: true, timeoutMs: 15_000 });
		assert.ok(result.download);
		return result.download;
	};
	const pass = (name: string) => process.stdout.write(`browser download integration: ${name} passed\n`);

	try {
		const alphaFolder = path.join(downloadsRoot, "Ayo", "Alpha");
		const betaFolder = path.join(downloadsRoot, "Ayo", "Beta");

		// The panel is hidden: nothing here ever gives the view bounds or shows it.
		await execute("session-a", "open", { url: `${base}/page` });
		const hiddenCheck = (lastView as unknown as { getVisible?: () => boolean }).getVisible;
		if (typeof hiddenCheck === "function") {
			assert.equal(hiddenCheck.call(lastView), false, "the panel must still be hidden");
		}

		// 1. A file with Content-Disposition is saved by itself, from the first request.
		const clicked = await execute("session-a", "click", { ref: "#csv" });
		assert.ok(clicked.download, "the click result must report the download");
		const csv = await waitDownload("session-a");
		assert.equal(csv.status, "completed");
		assert.equal(csv.file, "report.csv");
		assert.equal(csv.path, path.join(alphaFolder, "report.csv"));
		assert.equal(readFileSync(csv.path, "utf8"), CSV_BODY);
		assert.equal(csv.size, Buffer.byteLength(CSV_BODY));
		assert.equal(csv.host, `127.0.0.1:${address.port}`);
		assert.ok(!JSON.stringify(csv).includes(`${base}/`) && !JSON.stringify(csv).includes("http"), "no URL in what the agent sees");
		assert.equal(hits.csv, 1, "saved from the original request");
		pass("csv with content-disposition, hidden panel");

		// 2. The same name twice never overwrites.
		await execute("session-a", "click", { ref: "#csv" });
		const second = await waitDownload("session-a");
		assert.equal(second.path, path.join(alphaFolder, "report (1).csv"));
		assert.equal(readFileSync(csv.path, "utf8"), CSV_BODY);
		assert.equal(readFileSync(second.path, "utf8"), CSV_BODY);
		pass("same name twice");

		// 3. A blob made by script cannot be requested again, and still arrives.
		await execute("session-a", "click", { ref: "#blob" });
		const blob = await waitDownload("session-a");
		assert.equal(blob.status, "completed");
		assert.equal(blob.file, "from-script.csv");
		assert.equal(readFileSync(blob.path, "utf8"), "a,b\n1,2\n");
		pass("blob download from script");

		// 4. A POST on a page that needs a cookie: a second request is refused.
		await execute("session-a", "open", { url: `${base}/form` });
		await execute("session-a", "click", { ref: "#post" });
		const exported = await waitDownload("session-a");
		assert.equal(exported.status, "completed");
		assert.equal(exported.file, "export.csv");
		assert.equal(readFileSync(exported.path, "utf8"), CSV_BODY);
		assert.equal(hits.export, 1, "the export must be requested exactly once");
		pass("download after a POST with a cookie");

		// 5. Mark of the web stays on the saved file (Windows).
		if (process.platform === "win32") {
			const zone = readFileSync(`${csv.path}:Zone.Identifier`, "utf8");
			assert.match(zone, /ZoneId=3/);
			pass("mark of the web");
		}

		// 6. A program that can run code waits for the user.
		await execute("session-a", "open", { url: `${base}/page` });
		await execute("session-a", "click", { ref: "#exe" });
		const blockedMessage = await expectError(
			execute("session-a", "wait", { download: true, timeoutMs: 5_000 }),
			"DOWNLOAD_WAITING_FOR_APPROVAL",
			/setup\.exe/,
		);
		assert.match(blockedMessage, /allow/i);
		const listed = (await execute("session-a", "downloads")).downloads ?? [];
		const waiting = listed.find((download) => download.file === "setup.exe");
		assert.ok(waiting);
		assert.equal(waiting.status, "waiting");
		assert.match(waiting.reason ?? "", /can run code/);
		assert.ok(!existsSync(path.join(alphaFolder, "setup.exe")), "the program must not be saved");
		assert.equal(hits.exe, 1);
		pass("a program waits for approval");

		// 7. A download that breaks halfway gives a clear error and leaves no stray file.
		await execute("session-a", "click", { ref: "#broken" });
		const failure = await expectError(
			execute("session-a", "wait", { download: true, timeoutMs: 15_000 }),
			"DOWNLOAD_FAILED",
			/broken\.bin/,
		);
		assert.ok(failure.length > 20);
		// Chromium reports the end of the download a moment after the failure.
		for (let attempt = 0; attempt < 40 && existsSync(path.join(alphaFolder, "broken.bin")); attempt += 1) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.ok(!existsSync(path.join(alphaFolder, "broken.bin")), `a failed download must not leave a file: ${readdirSync(alphaFolder).map((name) => `${name}=${statSync(path.join(alphaFolder, name)).size}`).join(", ")}`);
		pass("failing download");

		// 8. Opening a download link directly reports the download, not an empty page.
		const direct = await execute("session-a", "open", { url: `${base}/direct.csv` });
		assert.equal(direct.url, "");
		assert.equal(direct.download?.file, "direct.csv");
		assert.equal((await waitDownload("session-a")).status, "completed");
		pass("opening a download link");

		// 9. Nothing started after the last action: a clear answer.
		await execute("session-a", "open", { url: `${base}/page` });
		await expectError(execute("session-a", "wait", { download: true, timeoutMs: 300 }), "DOWNLOAD_NOT_STARTED");
		pass("no download started");

		// 10. A second project goes to a second folder, and sessions stay apart.
		await execute("session-b", "open", { url: `${base}/page` });
		await execute("session-b", "click", { ref: "#csv" });
		const beta = await waitDownload("session-b");
		assert.equal(beta.path, path.join(betaFolder, "report.csv"));
		assert.equal(readFileSync(beta.path, "utf8"), CSV_BODY);
		const alphaList = (await execute("session-a", "downloads")).downloads ?? [];
		const betaList = (await execute("session-b", "downloads")).downloads ?? [];
		assert.ok(alphaList.length >= 5);
		assert.ok(alphaList.every((download) => download.path.startsWith(alphaFolder) || download.status === "waiting" || download.status === "failed" || download.path === ""),
			`session A must only see its own files: ${JSON.stringify(alphaList)}`);
		assert.deepEqual(betaList.map((download) => download.id), [beta.id]);
		assert.ok(!alphaList.some((download) => download.id === beta.id));
		assert.ok(!betaList.some((download) => alphaList.some((other) => other.id === download.id)));
		pass("two projects, two sessions");

		// The folders hold exactly what was saved, and nothing else.
		assert.deepEqual(readdirSync(alphaFolder).sort(), ["direct.csv", "export.csv", "from-script.csv", "report (1).csv", "report.csv"]);
		assert.deepEqual(readdirSync(betaFolder), ["report.csv"]);
		assert.deepEqual(shellCalls, [], "a saved file is never opened by itself");

		process.stdout.write("browser download integration passed\n");
	} finally {
		host.destroyAll();
		void host.dispose().catch(() => undefined);
		manager.dispose();
		window.destroy();
		server.close();
		server.closeAllConnections();
	}
}

function reportIntegrationResult(code: number): void {
	// The outer runner ends the process tree once it reads this line.
	process.stdout.write(`AO_BROWSER_DOWNLOAD_RESULT:${code}\n`);
}

void run().then(
	() => reportIntegrationResult(0),
	(error) => {
		console.error(error);
		reportIntegrationResult(1);
	},
);
