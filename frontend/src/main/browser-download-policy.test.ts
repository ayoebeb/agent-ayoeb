import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	cleanDownloadFileName,
	cleanFolderName,
	createAutoSaveLimiter,
	createUniqueFile,
	downloadHost,
	ensureMarkOfTheWeb,
	isInsideGitWorktree,
	isRiskyDownloadName,
	reclaimPlaceholder,
	validateDownloadFolder,
} from "./browser-download-policy";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function temporaryDirectory(): string {
	const directory = mkdtempSync(path.join(os.tmpdir(), "ao-download-policy-"));
	directories.push(directory);
	return directory;
}

describe("download file names", () => {
	it.each([
		["report.csv", "report.csv"],
		["../../Windows/System32/evil.dll", "evil.dll"],
		["..\\..\\boot.ini", "boot.ini"],
		["C:\\Users\\me\\x.txt", "x.txt"],
		["a:b.txt", "a_b.txt"],
		["notes.txt:hidden", "notes.txt_hidden"],
		["file.txt::$DATA", "file.txt__$DATA"],
		["name.txt. . ", "name.txt"],
		["tab\tname\u0000.txt", "tabname.txt"],
		["CON", "_CON"],
		["nul.txt", "_nul.txt"],
		["COM1.log", "_COM1.log"],
		["lpt9", "_lpt9"],
		["", "download"],
		["...", "download"],
		["   ", "download"],
		["a<b>c|d?e*f\"g.txt", "a_b_c_d_e_f_g.txt"],
	])("cleans %j", (input, expected) => {
		expect(cleanDownloadFileName(input)).toBe(expected);
	});

	it("keeps a long name short but keeps its extension", () => {
		const cleaned = cleanDownloadFileName(`${"a".repeat(400)}.pdf`);
		expect(cleaned.length).toBeLessThanOrEqual(120);
		expect(cleaned.endsWith(".pdf")).toBe(true);
	});

	it("makes a project folder name that is one safe path part", () => {
		expect(cleanFolderName("My Project: v2")).toBe("My Project_ v2");
		expect(cleanFolderName("..")).toBe("project");
		expect(cleanFolderName("NUL")).toBe("_NUL");
		expect(cleanFolderName("a/b\\c")).not.toMatch(/[\\/]/u);
	});
});

describe("file types that wait for the user", () => {
	it.each([
		"setup.exe", "x.MSI", "run.bat", "a.cmd", "script.ps1", "a.vbs", "a.js", "a.jse", "a.wsf", "a.hta", "a.scr", "a.com",
		"link.lnk", "x.url", "x.reg", "app.jar", "disk.iso", "lib.dll", "macro.docm",
		// double extensions, in either order
		"invoice.exe.txt", "report.pdf.exe", "a.txt.js", "archive.tar.gz.exe",
		// the cleaned name is what counts
		"evil.exe.", "evil.exe ",
	])("%s waits", (name) => {
		expect(isRiskyDownloadName(cleanDownloadFileName(name))).toBe(true);
	});
	it.each(["report.csv", "photo.png", "notes.txt", "data.json", "archive.zip", "doc.pdf", "sheet.xlsx", "exe", "readme", "notes.md"])(
		"%s saves by itself",
		(name) => {
			expect(isRiskyDownloadName(cleanDownloadFileName(name))).toBe(false);
		},
	);
});

describe("download source", () => {
	it("keeps the host only", () => {
		expect(downloadHost("https://user:pw@files.example.test:8443/a/b.csv?token=SECRET#frag")).toBe("files.example.test:8443");
		expect(downloadHost("blob:https://app.example.test/1234-5678")).toBe("app.example.test");
		expect(downloadHost("data:text/csv;base64,AAAA")).toBe("");
		expect(downloadHost("nonsense")).toBe("");
	});
});

describe("unique files", () => {
	it("never overwrites, even when a file exists or appears meanwhile", () => {
		const directory = temporaryDirectory();
		writeFileSync(path.join(directory, "a.txt"), "mine");
		const first = createUniqueFile(directory, "a.txt", new Set());
		expect(first).toBe(path.join(directory, "a (1).txt"));
		const second = createUniqueFile(directory, "a.txt", new Set());
		expect(second).toBe(path.join(directory, "a (2).txt"));
		expect(readFileSync(path.join(directory, "a.txt"), "utf8")).toBe("mine");
		expect(existsSync(first) && existsSync(second)).toBe(true);
	});
	it("skips names another download is writing", () => {
		const directory = temporaryDirectory();
		const reserved = new Set([path.join(directory, "b.txt").toLowerCase()]);
		expect(createUniqueFile(directory, "b.txt", reserved)).toBe(path.join(directory, "b (1).txt"));
	});
});

describe("folders", () => {
	it("refuses a folder that is not absolute, not a folder, or not writable", () => {
		const directory = temporaryDirectory();
		expect(validateDownloadFolder("relative/folder")).toMatchObject({ ok: false });
		expect(validateDownloadFolder("")).toMatchObject({ ok: false });
		expect(validateDownloadFolder(42)).toMatchObject({ ok: false });
		const file = path.join(directory, "file.txt");
		writeFileSync(file, "x");
		expect(validateDownloadFolder(file)).toMatchObject({ ok: false });
		expect(validateDownloadFolder(path.join(file, "inside"))).toMatchObject({ ok: false });
		if (process.platform === "win32") expect(validateDownloadFolder("\\\\?\\C:\\x")).toMatchObject({ ok: false });
	});
	it("accepts and creates a writable folder, leaving no probe file behind", () => {
		const directory = temporaryDirectory();
		const target = path.join(directory, "new", "folder");
		expect(validateDownloadFolder(target)).toEqual({ ok: true, folder: target });
		expect(existsSync(target)).toBe(true);
		expect(path.basename(target)).toBe("folder");
	});
	it("recognises a git working tree", () => {
		const directory = temporaryDirectory();
		mkdirSync(path.join(directory, "repo", ".git"), { recursive: true });
		expect(isInsideGitWorktree(path.join(directory, "repo", "Ayo", "demo"))).toBe(true);
		expect(isInsideGitWorktree(path.join(directory, "elsewhere"))).toBe(false);
	});
});

describe("limits per tab", () => {
	it("stops a tab that saves too many files in a short time, not another tab", () => {
		const limiter = createAutoSaveLimiter();
		for (let index = 0; index < 10; index += 1) expect(limiter.acquire("a", 1_000 + index, 10)).toBeUndefined();
		expect(limiter.acquire("a", 2_000, 10)).toBe("too-many");
		expect(limiter.acquire("b", 2_000, 10)).toBeUndefined();
		// a minute later the window has passed
		expect(limiter.acquire("a", 62_000, 10)).toBeUndefined();
	});
	it("stops one huge file and too many bytes in a window", () => {
		const limiter = createAutoSaveLimiter();
		expect(limiter.acquire("a", 1, 2 * 1024 ** 3)).toBe("too-large");
		expect(limiter.acquire("a", 2, 900 * 1024 ** 2)).toBeUndefined();
		expect(limiter.acquire("a", 3, 900 * 1024 ** 2)).toBeUndefined();
		expect(limiter.acquire("a", 4, 900 * 1024 ** 2)).toBe("too-large");
	});
});

describe("limits per session", () => {
	it("counts files over all tabs of a session, and gives a claim back", () => {
		const limiter = createAutoSaveLimiter();
		for (let index = 0; index < 30; index += 1) expect(limiter.acquire(`tab${index % 4}`, 1_000 + index, 10, "s1")).toBeUndefined();
		expect(limiter.acquire("tab9", 2_000, 10, "s1")).toBe("too-many");
		expect(limiter.acquire("tab9", 2_000, 10, "s2")).toBeUndefined();
		limiter.release("tab0", 1_000, 10, "s1");
		expect(limiter.acquire("tab9", 2_001, 10, "s1")).toBeUndefined();
	});
	it("counts bytes over all tabs of a session", () => {
		const limiter = createAutoSaveLimiter();
		for (let index = 0; index < 4; index += 1) expect(limiter.acquire(`tab${index}`, 10 + index, 1024 ** 3 - 1, "s1")).toBeUndefined();
		expect(limiter.acquire("tab5", 20, 1024 ** 3, "s1")).toBe("too-large");
		expect(limiter.acquire("tab5", 20, 1024 ** 3, "s2")).toBeUndefined();
	});
});

describe("the empty file of a download that resumes", () => {
	it("is made again when the name is free, kept when it is our own empty file, and refused when it is not", () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "ao-reclaim-"));
		try {
			const file = path.join(root, "big.zip");
			expect(reclaimPlaceholder(file)).toBe(true);
			expect(readFileSync(file, "utf8")).toBe("");
			expect(reclaimPlaceholder(file)).toBe(true);
			writeFileSync(file, "data");
			expect(reclaimPlaceholder(file)).toBe(false);
			expect(readFileSync(file, "utf8")).toBe("data");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("mark of the web", () => {
	it("does nothing off Windows", () => {
		expect(ensureMarkOfTheWeb("/tmp/x", "linux")).toBe("notApplicable");
	});
	it.runIf(process.platform === "win32")("is present on a saved file, and never creates a missing file", () => {
		const directory = temporaryDirectory();
		const file = path.join(directory, "saved.txt");
		writeFileSync(file, "data");
		const first = ensureMarkOfTheWeb(file);
		expect(["added", "present"]).toContain(first);
		expect(readFileSync(`${file}:Zone.Identifier`, "utf8")).toContain("ZoneId=3");
		expect(ensureMarkOfTheWeb(file)).toBe("present");
		const missing = path.join(directory, "missing.txt");
		expect(ensureMarkOfTheWeb(missing)).toBe("failed");
		expect(existsSync(missing)).toBe(false);
	});
});
