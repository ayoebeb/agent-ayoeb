import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserDownloadManager, type DownloadOwner } from "./browser-download-manager";
import { createBrowserDownloadSettings } from "./browser-download-settings";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

class FakeItem extends EventEmitter {
	receivedBytes = 0;
	totalBytes = 10;
	paused = false;
	setSavePath = vi.fn();
	pause = vi.fn();
	resume = vi.fn();
	cancel = vi.fn(() => {
		this.emit("done", {}, "cancelled");
	});
	constructor(
		public name = "report.csv",
		public url = "https://files.example.test/export?token=SECRET&user=me",
	) {
		super();
	}
	getFilename = () => this.name;
	getURL = () => this.url;
	getURLChain = () => [this.url];
	getReceivedBytes = () => this.receivedBytes;
	getTotalBytes = () => this.totalBytes;
	isPaused = () => this.paused;
	canResume = () => false;
	savedPath = (): string => this.setSavePath.mock.calls[0]?.[0] as string;
}

type Tab = { id: number; isDestroyed: () => boolean; downloadURL: ReturnType<typeof vi.fn> };

function setup(options: { downloadsDirectory?: string } = {}) {
	const root = mkdtempSync(path.join(os.tmpdir(), "ao-auto-downloads-"));
	directories.push(root);
	const downloadsDirectory = options.downloadsDirectory ?? path.join(root, "Downloads");
	mkdirSync(downloadsDirectory, { recursive: true });
	const historyPath = path.join(root, "data", "browser-downloads.json");
	const settingsPath = path.join(root, "data", "browser-download-settings.json");
	const owners = new Map<Tab, DownloadOwner>();
	let nextId = 0;
	const trashItem = vi.fn(async (filePath: string) => { rmSync(filePath); });
	const shell = { openPath: vi.fn(async () => ""), showItemInFolder: vi.fn(), trashItem };
	const make = () => {
		const settings = createBrowserDownloadSettings({ filePath: settingsPath, downloadsRoot: downloadsDirectory });
		const manager = createBrowserDownloadManager({
			downloadsDirectory,
			historyPath,
			shell,
			notify: vi.fn(),
			createId: () => `d${++nextId}`,
			settings,
			ownerOf: (webContents) => owners.get(webContents as unknown as Tab),
		});
		return { settings, manager };
	};
	const { settings, manager } = make();
	const session = new EventEmitter();
	manager.attach(session as never);
	let nextTab = 1;
	const tab = (sessionId: string, project?: { id: string; name: string }): Tab => {
		const created: Tab = { id: nextTab++, isDestroyed: () => false, downloadURL: vi.fn() };
		owners.set(created, { sessionId, ...(project ? { project } : {}) });
		return created;
	};
	// Chromium announces a download to the app; the app answers inside the event.
	const start = (webContents: Tab, item: FakeItem) => {
		const event = { preventDefault: vi.fn() };
		session.emit("will-download", event, item, webContents);
		return event;
	};
	const finish = (item: FakeItem, content = "a,b\n1,2\n") => {
		writeFileSync(item.savedPath(), content);
		item.receivedBytes = Buffer.byteLength(content);
		item.emit("done", {}, "completed");
	};
	return { root, downloadsDirectory, historyPath, settingsPath, manager, settings, session, tab, start, finish, shell, trashItem, make, owners };
}

const demo = { id: "p-demo", name: "Demo Shop" };
const other = { id: "p-other", name: "Other App" };

describe("saving by itself", () => {
	it("saves a CSV from the original request: no prompt, no second request", () => {
		const test = setup();
		const tab = test.tab("s1", demo);
		const item = new FakeItem("report.csv");
		const event = test.start(tab, item);

		expect(event.preventDefault).not.toHaveBeenCalled();
		const expected = path.join(test.downloadsDirectory, "Ayo", "Demo Shop", "report.csv");
		expect(item.setSavePath).toHaveBeenCalledExactlyOnceWith(expected);
		// Nothing asks the page for the file again.
		expect(tab.downloadURL).not.toHaveBeenCalled();
		expect(test.manager.list().downloads).toMatchObject([{ status: "progressing", folderName: "Demo Shop" }]);

		test.finish(item);
		expect(readFileSync(expected, "utf8")).toBe("a,b\n1,2\n");
		expect(test.manager.listForSession("s1")).toMatchObject([
			{ file: "report.csv", path: expected, size: 8, status: "completed", host: "files.example.test" },
		]);
	});

	it("saves a blob download from JavaScript and a download after a POST in the same way", () => {
		const test = setup();
		const tab = test.tab("s1", demo);
		const blob = new FakeItem("export.json", "blob:https://app.example.test/0b1c2d");
		const post = new FakeItem("statement.csv", "https://app.example.test/export");
		expect(test.start(tab, blob).preventDefault).not.toHaveBeenCalled();
		expect(test.start(tab, post).preventDefault).not.toHaveBeenCalled();
		test.finish(blob, "{}");
		test.finish(post);
		expect(test.manager.listForSession("s1").map((download) => [download.file, download.status, download.host])).toEqual([
			["export.json", "completed", "app.example.test"],
			["statement.csv", "completed", "app.example.test"],
		]);
		expect(tab.downloadURL).not.toHaveBeenCalled();
	});

	it("never overwrites: the same name twice, and a file that was already there", () => {
		const test = setup();
		const tab = test.tab("s1", demo);
		const folder = path.join(test.downloadsDirectory, "Ayo", "Demo Shop");
		mkdirSync(folder, { recursive: true });
		writeFileSync(path.join(folder, "report.csv"), "precious");
		const first = new FakeItem("report.csv");
		const second = new FakeItem("report.csv");
		test.start(tab, first);
		test.start(tab, second);
		expect(first.savedPath()).toBe(path.join(folder, "report (1).csv"));
		expect(second.savedPath()).toBe(path.join(folder, "report (2).csv"));
		test.finish(first, "one");
		test.finish(second, "two");
		expect(readFileSync(path.join(folder, "report.csv"), "utf8")).toBe("precious");
		expect(readFileSync(first.savedPath(), "utf8")).toBe("one");
		expect(readFileSync(second.savedPath(), "utf8")).toBe("two");
	});

	it("saves while the panel is hidden: the tab, not the window, decides", () => {
		const test = setup();
		const tab = test.tab("s1", demo);
		// No renderer window takes part: the event carries the tab only.
		const item = new FakeItem("hidden.txt");
		expect(test.start(tab, item).preventDefault).not.toHaveBeenCalled();
		test.finish(item);
		expect(test.manager.listForSession("s1")[0]).toMatchObject({ status: "completed" });
	});

	it("puts two projects in two folders, and a browser without a project in Downloads\\Ayo", () => {
		const test = setup();
		const a = new FakeItem("a.txt");
		const b = new FakeItem("b.txt");
		const none = new FakeItem("c.txt");
		test.start(test.tab("s1", demo), a);
		test.start(test.tab("s2", other), b);
		test.start(test.tab("s3"), none);
		expect(path.dirname(a.savedPath())).toBe(path.join(test.downloadsDirectory, "Ayo", "Demo Shop"));
		expect(path.dirname(b.savedPath())).toBe(path.join(test.downloadsDirectory, "Ayo", "Other App"));
		expect(path.dirname(none.savedPath())).toBe(path.join(test.downloadsDirectory, "Ayo"));
	});

	it("uses the folder the user picked for one project only", () => {
		const test = setup();
		const chosen = path.join(test.root, "Chosen");
		test.settings.set({ projectId: demo.id, projectName: demo.name, folder: chosen });
		const a = new FakeItem("a.txt");
		const b = new FakeItem("b.txt");
		test.start(test.tab("s1", demo), a);
		test.start(test.tab("s2", other), b);
		expect(path.dirname(a.savedPath())).toBe(chosen);
		expect(path.dirname(b.savedPath())).toBe(path.join(test.downloadsDirectory, "Ayo", "Other App"));
		test.settings.set({ projectId: demo.id, projectName: demo.name, folder: null });
		const c = new FakeItem("c.txt");
		test.start(test.tab("s1", demo), c);
		expect(path.dirname(c.savedPath())).toBe(path.join(test.downloadsDirectory, "Ayo", "Demo Shop"));
	});

	it("cleans a name from the page before it becomes a path", () => {
		const test = setup();
		const item = new FakeItem("..\\..\\Windows\\CON.txt:evil");
		test.start(test.tab("s1", demo), item);
		expect(path.dirname(item.savedPath())).toBe(path.join(test.downloadsDirectory, "Ayo", "Demo Shop"));
		expect(path.basename(item.savedPath())).toBe("_CON.txt_evil");
	});

	it("does not keep the URL, its query or cookies anywhere it reports", () => {
		const test = setup();
		const item = new FakeItem("report.csv", "https://files.example.test/private/path?token=SECRET&session=abc");
		test.start(test.tab("s1", demo), item);
		test.finish(item);
		const everything = JSON.stringify([test.manager.list(), test.manager.listForSession("s1"), readFileSync(test.historyPath, "utf8")]);
		expect(everything).not.toContain("SECRET");
		expect(everything).not.toContain("/private/path");
		expect(everything).toContain("files.example.test");
	});
});

describe("what still waits for the user", () => {
	it.each(["setup.exe", "install.MSI", "run.bat", "a.cmd", "x.ps1", "x.vbs", "x.js", "x.hta", "x.scr", "x.lnk", "x.reg", "x.jar", "x.iso", "x.dll", "invoice.exe.txt", "report.pdf.exe"])(
		"%s is blocked until the user allows it",
		(name) => {
			const test = setup();
			const tab = test.tab("s1", demo);
			const item = new FakeItem(name);
			const event = test.start(tab, item);
			expect(event.preventDefault).toHaveBeenCalled();
			expect(item.setSavePath).not.toHaveBeenCalled();
			expect(test.manager.list().downloads).toMatchObject([{ status: "blocked", reason: "risky-type" }]);
			expect(existsSync(path.join(test.downloadsDirectory, "Ayo"))).toBe(false);
			expect(test.manager.listForSession("s1")).toMatchObject([
				{ status: "waiting", path: "", reason: expect.stringContaining("can run code") },
			]);
		},
	);

	it("saves a blocked file into the project folder once the user allows it", async () => {
		const test = setup();
		const tab = test.tab("s1", demo);
		const first = new FakeItem("setup.exe");
		test.start(tab, first);
		const row = test.manager.list().downloads[0]!;
		// "Download" in the panel: Chromium asks for the file again through the tab.
		tab.downloadURL.mockImplementation(() => {
			const replay = new FakeItem("setup.exe");
			test.session.emit("will-download", { preventDefault: vi.fn() }, replay, tab);
			replayed.push(replay);
		});
		const replayed: FakeItem[] = [];
		await test.manager.action({ id: row.id, action: "allow" });
		expect(replayed).toHaveLength(1);
		expect(replayed[0]!.savedPath()).toBe(path.join(test.downloadsDirectory, "Ayo", "Demo Shop", "setup.exe"));
		expect(test.manager.listForSession("s1")).toMatchObject([{ file: "setup.exe", status: "downloading" }]);
	});

	it("waits when the project is set to ask first", () => {
		const test = setup();
		test.settings.set({ projectId: demo.id, projectName: demo.name, askFirst: true });
		const item = new FakeItem("report.csv");
		expect(test.start(test.tab("s1", demo), item).preventDefault).toHaveBeenCalled();
		expect(test.manager.list().downloads[0]).toMatchObject({ status: "blocked", reason: "ask-first" });
		test.settings.set({ projectId: demo.id, projectName: demo.name, askFirst: false });
		const next = new FakeItem("again.csv");
		expect(test.start(test.tab("s1", demo), next).preventDefault).not.toHaveBeenCalled();
	});

	it("waits when it cannot tell whose tab it is", () => {
		const test = setup();
		const event = { preventDefault: vi.fn() };
		test.session.emit("will-download", event, new FakeItem(), { id: 99, isDestroyed: () => false, downloadURL: vi.fn() });
		expect(event.preventDefault).toHaveBeenCalled();
		const sessionLevel = { preventDefault: vi.fn() };
		test.session.emit("will-download", sessionLevel, new FakeItem("other.csv"), null);
		expect(sessionLevel.preventDefault).toHaveBeenCalled();
	});

	it("waits when the project of the session could not be looked up, then saves once it is known", () => {
		const test = setup();
		// The project is set to ask first, but the lookup of the project failed.
		test.settings.set({ projectId: demo.id, projectName: demo.name, askFirst: true });
		const tab = test.tab("s1");
		test.owners.set(tab, { sessionId: "s1", projectUnknown: true });
		const item = new FakeItem("report.csv");
		expect(test.start(tab, item).preventDefault).toHaveBeenCalled();
		expect(item.setSavePath).not.toHaveBeenCalled();
		expect(test.manager.list().downloads[0]).toMatchObject({ status: "blocked", reason: "no-folder" });
		expect(existsSync(path.join(test.downloadsDirectory, "Ayo"))).toBe(false);
		// Once the lookup worked, the project's own setting counts again.
		test.owners.set(tab, { sessionId: "s1" });
		const next = new FakeItem("again.csv");
		expect(test.start(tab, next).preventDefault).not.toHaveBeenCalled();
		expect(next.savedPath()).toBe(path.join(test.downloadsDirectory, "Ayo", "again.csv"));
	});

	it("removes the empty file and gives the slot back when Chromium refuses the save path", () => {
		const test = setup();
		const tab = test.tab("s1", demo);
		const folder = path.join(test.downloadsDirectory, "Ayo", "Demo Shop");
		// More failures than a tab may start in a minute: none of them may use up a slot.
		for (let attempt = 0; attempt < 12; attempt += 1) {
			const broken = new FakeItem(`broken-${attempt}.csv`, `https://files.example.test/${attempt}`);
			broken.setSavePath.mockImplementation(() => { throw new Error("refused"); });
			expect(test.start(tab, broken).preventDefault).toHaveBeenCalled();
		}
		expect(readdirSync(folder)).toEqual([]);
		const fine = new FakeItem("fine.csv");
		expect(test.start(tab, fine).preventDefault).not.toHaveBeenCalled();
		expect(fine.savedPath()).toBe(path.join(folder, "fine.csv"));
	});

	it("waits instead of saving into a git working tree", () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "ao-auto-downloads-git-"));
		directories.push(root);
		mkdirSync(path.join(root, ".git"));
		const test = setup({ downloadsDirectory: path.join(root, "Downloads") });
		const item = new FakeItem();
		expect(test.start(test.tab("s1", demo), item).preventDefault).toHaveBeenCalled();
		expect(test.manager.list().downloads[0]).toMatchObject({ status: "blocked", reason: "no-folder" });
	});

	it("stops a tab in a loop: the files over the limit wait, another tab is unaffected", () => {
		const test = setup();
		const tab = test.tab("s1", demo);
		const events = Array.from({ length: 12 }, (_, index) => test.start(tab, new FakeItem(`f${index}.txt`, `https://files.example.test/f${index}`)));
		expect(events.slice(0, 10).every((event) => !event.preventDefault.mock.calls.length)).toBe(true);
		expect(events.slice(10).every((event) => event.preventDefault.mock.calls.length === 1)).toBe(true);
		expect(test.manager.list().downloads.filter((download) => download.status === "blocked")).toHaveLength(2);
		expect(test.manager.list().downloads.find((download) => download.status === "blocked")).toMatchObject({ reason: "too-many" });
		expect(test.start(test.tab("s1", demo), new FakeItem("fine.txt")).preventDefault).not.toHaveBeenCalled();
	});

	it("also limits the whole session: popups and new tabs do not start with a fresh allowance", () => {
		const test = setup();
		const tabs = Array.from({ length: 4 }, () => test.tab("s1", demo));
		const events = tabs.flatMap((tab, tabIndex) =>
			Array.from({ length: 8 }, (_, index) => test.start(tab, new FakeItem(`t${tabIndex}-${index}.txt`, `https://files.example.test/${tabIndex}/${index}`))));
		// Eight per tab is within every tab's own limit, but 32 files in a minute is not.
		expect(events.slice(0, 30).every((event) => event.preventDefault.mock.calls.length === 0)).toBe(true);
		expect(events.slice(30).every((event) => event.preventDefault.mock.calls.length === 1)).toBe(true);
		expect(test.manager.list().downloads.filter((download) => download.status === "blocked")).toMatchObject([{ reason: "too-many" }, { reason: "too-many" }]);
		// Another session is not held back by it.
		expect(test.start(test.tab("s2", demo), new FakeItem("other.txt")).preventDefault).not.toHaveBeenCalled();
	});

	it("counts the bytes of one session over all its tabs", () => {
		const test = setup();
		const tabs = Array.from({ length: 3 }, () => test.tab("s1", demo));
		const big = (tab: (typeof tabs)[number], name: string) => {
			const item = new FakeItem(name, `https://files.example.test/${name}`);
			item.totalBytes = 900 * 1024 ** 2;
			return test.start(tab, item);
		};
		// 4 GiB for the session: four 900 MB files fit (each tab stays far below its own 2 GiB).
		const results = Array.from({ length: 6 }, (_, index) => big(tabs[index % 3]!, `big${index}.bin`));
		expect(results.slice(0, 4).every((event) => event.preventDefault.mock.calls.length === 0)).toBe(true);
		expect(results.slice(4).every((event) => event.preventDefault.mock.calls.length === 1)).toBe(true);
		expect(test.manager.list().downloads.filter((download) => download.status === "blocked")).toMatchObject([{ reason: "too-large" }, { reason: "too-large" }]);
	});

	it("waits for every type that can launch something, also behind another extension", () => {
		const test = setup();
		const tab = test.tab("s1", demo);
		const names = ["a.settingcontent-ms", "a.library-ms", "a.search-ms", "a.searchconnector-ms", "a.scf", "a.theme", "a.themepack",
			"a.deskthemepack", "a.diagcab", "a.diagcfg", "a.diagpkg", "a.xbap", "a.vb", "a.wsc", "a.sct", "a.slk", "a.iqy", "a.rqy", "a.dqy",
			"a.oqy", "a.website", "a.rdp", "a.ade", "a.adp", "a.mda", "a.mde", "a.accde", "a.csh", "a.ksh", "a.udl", "a.cab", "photo.jpg.RDP"];
		for (const name of names) {
			// Distinct tabs: this is about the type, not about the limits.
			const event = test.start(test.tab("s-" + name, demo), new FakeItem(name, `https://files.example.test/${name}`));
			expect(event.preventDefault, name).toHaveBeenCalled();
		}
		expect(tab).toBeDefined();
		expect(test.manager.list().downloads.every((download) => download.status === "blocked" && download.reason === "risky-type")).toBe(true);
	});

	it("does not resume over a file another program put there after the download broke off", async () => {
		const test = setup();
		const tab = test.tab("s1", demo);
		const item = new FakeItem("big.zip");
		item.canResume = () => true;
		test.start(tab, item);
		const target = item.savedPath();
		item.emit("updated", {}, "interrupted");
		expect(existsSync(target)).toBe(false);
		// Someone else saves a file under that name meanwhile.
		writeFileSync(target, "someone else's data");
		await expect(test.manager.action({ id: "d1", action: "resume" })).rejects.toThrow(/not resumed/);
		expect(item.resume).not.toHaveBeenCalled();
		expect(item.cancel).toHaveBeenCalled();
		expect(readFileSync(target, "utf8")).toBe("someone else's data");
	});

	it("resumes into a fresh empty file when the name is still free", async () => {
		const test = setup();
		const tab = test.tab("s1", demo);
		const item = new FakeItem("big.zip");
		item.canResume = () => true;
		test.start(tab, item);
		const target = item.savedPath();
		item.emit("updated", {}, "interrupted");
		expect(existsSync(target)).toBe(false);
		await test.manager.action({ id: "d1", action: "resume" });
		expect(item.resume).toHaveBeenCalled();
		expect(readFileSync(target, "utf8")).toBe("");
	});

	it("holds a file that is announced as too large", () => {
		const test = setup();
		const item = new FakeItem("huge.bin");
		item.totalBytes = 5 * 1024 ** 3;
		expect(test.start(test.tab("s1", demo), item).preventDefault).toHaveBeenCalled();
		expect(test.manager.list().downloads[0]).toMatchObject({ status: "blocked", reason: "too-large" });
	});

	it("cancels a file of unknown size that grows too large and puts it back to wait", () => {
		const test = setup();
		const tab = test.tab("s1", demo);
		const item = new FakeItem("stream.bin");
		item.totalBytes = 0;
		test.start(tab, item);
		const placeholder = item.savedPath();
		item.receivedBytes = 2 * 1024 ** 3;
		item.emit("updated", {}, "progressing");
		expect(item.cancel).toHaveBeenCalled();
		expect(test.manager.list().downloads).toMatchObject([{ status: "blocked", reason: "too-large" }]);
		expect(existsSync(placeholder)).toBe(false);
	});
});

describe("each session sees only its own downloads", () => {
	it("keeps two sessions apart, for the list and for waiting", async () => {
		const test = setup();
		const a = test.tab("s1", demo);
		const b = test.tab("s2", demo);
		const first = new FakeItem("one.txt");
		const second = new FakeItem("two.txt");
		test.manager.markAction("s1");
		test.manager.markAction("s2");
		test.start(a, first);
		test.start(b, second);
		test.finish(first);
		test.finish(second);
		expect(test.manager.listForSession("s1").map((download) => download.file)).toEqual(["one.txt"]);
		expect(test.manager.listForSession("s2").map((download) => download.file)).toEqual(["two.txt"]);
		expect(test.manager.listForSession("s3")).toEqual([]);
		await expect(test.manager.waitForDownload("s1", 200)).resolves.toMatchObject({ file: "one.txt" });
		await expect(test.manager.waitForDownload("s3", 100)).rejects.toMatchObject({ code: "DOWNLOAD_NOT_STARTED" });
		expect(test.manager.startedSince("s2", 0).map((download) => download.file)).toEqual(["two.txt"]);
	});
});

describe("waiting for the download an action started", () => {
	it("waits for a download in progress and returns its path", async () => {
		const test = setup();
		const tab = test.tab("s1", demo);
		test.manager.markAction("s1");
		const item = new FakeItem("slow.csv");
		test.start(tab, item);
		const waiting = test.manager.waitForDownload("s1", 5_000);
		setTimeout(() => test.finish(item), 120);
		await expect(waiting).resolves.toMatchObject({ file: "slow.csv", status: "completed", path: item.savedPath() });
	});

	it("only looks at downloads that began after the last action", async () => {
		const clock = { now: 1_000 };
		const test = setup();
		const manager = createBrowserDownloadManager({
			downloadsDirectory: test.downloadsDirectory,
			historyPath: path.join(test.root, "other-history.json"),
			shell: test.shell,
			notify: vi.fn(),
			now: () => clock.now,
			settings: test.settings,
			ownerOf: (webContents) => test.owners.get(webContents as unknown as Tab),
		});
		const session = new EventEmitter();
		manager.attach(session as never);
		const tab = test.tab("s1", demo);
		const old = new FakeItem("old.txt");
		session.emit("will-download", { preventDefault: vi.fn() }, old, tab);
		writeFileSync(old.savedPath(), "x");
		old.emit("done", {}, "completed");
		clock.now = 5_000;
		manager.markAction("s1");
		await expect(manager.waitForDownload("s1", 100)).rejects.toMatchObject({ code: "DOWNLOAD_NOT_STARTED" });
	});

	it.each([
		["a failed download", "interrupted", "DOWNLOAD_FAILED", /did not finish/u],
		["a cancelled download", "cancelled", "DOWNLOAD_CANCELLED", /cancelled/u],
	] as const)("fails clearly for %s", async (_name, state, code, message) => {
		const test = setup();
		test.manager.markAction("s1");
		const item = new FakeItem("broken.csv");
		test.start(test.tab("s1", demo), item);
		item.emit("done", {}, state);
		await expect(test.manager.waitForDownload("s1", 200)).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
		const listed = test.manager.listForSession("s1")[0]!;
		expect(listed.status).toBe(state === "interrupted" ? "failed" : "cancelled");
		expect(listed.reason).toBeTruthy();
		// The empty placeholder of a download that never wrote anything is gone.
		expect(existsSync(item.savedPath())).toBe(false);
	});

	it("fails clearly for a download that waits for approval", async () => {
		const test = setup();
		test.manager.markAction("s1");
		test.start(test.tab("s1", demo), new FakeItem("setup.exe"));
		await expect(test.manager.waitForDownload("s1", 200)).rejects.toMatchObject({
			code: "DOWNLOAD_WAITING_FOR_APPROVAL",
			message: expect.stringContaining("waiting for the user's approval"),
		});
	});

	it("fails clearly when a download does not finish in time", async () => {
		const test = setup();
		test.manager.markAction("s1");
		test.start(test.tab("s1", demo), new FakeItem("never.csv"));
		await expect(test.manager.waitForDownload("s1", 150)).rejects.toMatchObject({ code: "DOWNLOAD_TIMEOUT" });
	});
});

describe("history across folders", () => {
	it("keeps rows of the old folder and of several project folders working after a restart", async () => {
		const test = setup();
		const chosen = path.join(test.root, "Chosen");
		test.settings.set({ projectId: demo.id, projectName: demo.name, folder: chosen });
		const inChosen = new FakeItem("chosen.txt");
		const inOther = new FakeItem("other.txt");
		test.start(test.tab("s1", demo), inChosen);
		test.start(test.tab("s2", other), inOther);
		test.finish(inChosen);
		test.finish(inOther);
		// A row from before projects had folders: saved straight in Downloads.
		const legacyPath = path.join(test.downloadsDirectory, "legacy.txt");
		writeFileSync(legacyPath, "legacy");
		const saved = JSON.parse(readFileSync(test.historyPath, "utf8")) as Array<Record<string, unknown>>;
		saved.push({
			id: "legacy", fileName: "legacy.txt", savePath: legacyPath, receivedBytes: 6, totalBytes: 6,
			startedAt: 1, updatedAt: 1, status: "completed",
		});
		writeFileSync(test.historyPath, JSON.stringify(saved));

		test.manager.dispose();
		const { manager } = test.make();
		expect(manager.list().downloads.map((download) => [download.fileName, download.folderName, download.fileRemovable])).toEqual(
			expect.arrayContaining([
				["chosen.txt", "Chosen", true],
				["other.txt", "Other App", true],
				["legacy.txt", undefined, true],
			]),
		);
		await manager.action({ id: "d1", action: "show" });
		expect(test.shell.showItemInFolder).toHaveBeenCalledWith(inChosen.savedPath());
		await manager.action({ id: "d2", action: "remove" });
		await manager.action({ id: "legacy", action: "remove" });
		expect(test.trashItem).toHaveBeenCalledWith(inOther.savedPath());
		expect(test.trashItem).toHaveBeenCalledWith(legacyPath);
		expect(existsSync(inChosen.savedPath())).toBe(true);
	});

	it("never touches a file outside the folder a row was saved in", async () => {
		const test = setup();
		const victim = path.join(test.root, "precious.txt");
		writeFileSync(victim, "keep");
		const outside = path.join(test.root, "elsewhere");
		mkdirSync(outside);
		const inside = path.join(test.downloadsDirectory, "Ayo", "Demo Shop");
		mkdirSync(inside, { recursive: true });
		const row = (id: string, savePath: string, rootDir?: string) => ({
			id, fileName: path.basename(savePath), savePath, ...(rootDir ? { rootDir } : {}), receivedBytes: 4, totalBytes: 4,
			startedAt: 1, updatedAt: 1, status: "completed",
		});
		mkdirSync(path.dirname(test.historyPath), { recursive: true });
		writeFileSync(test.historyPath, JSON.stringify([
			// a row that claims a folder the app never saved into
			row("fake-root", victim, test.root),
			// a path that climbs out of its own folder
			row("climb", path.join(inside, "..", "..", "..", "..", "precious.txt"), inside),
			// a row whose file is outside the legacy folder
			row("legacy-outside", victim),
			// a good one
			row("good", path.join(inside, "ok.txt"), inside),
		]));
		writeFileSync(path.join(inside, "ok.txt"), "ok");
		test.manager.dispose();
		const { manager } = test.make();
		expect(manager.list().downloads.map((download) => download.id)).toEqual(["good"]);
		await manager.action({ id: "good", action: "remove" });
		expect(readFileSync(victim, "utf8")).toBe("keep");
		expect(test.trashItem).toHaveBeenCalledExactlyOnceWith(path.join(inside, "ok.txt"));
	});
});

describe.runIf(process.platform === "win32")("mark of the web on saved files", () => {
	it("is present on a file the panel saved", () => {
		const test = setup();
		const item = new FakeItem("report.csv");
		test.start(test.tab("s1", demo), item);
		test.finish(item);
		expect(readFileSync(`${item.savedPath()}:Zone.Identifier`, "utf8")).toContain("ZoneId=3");
	});
});
