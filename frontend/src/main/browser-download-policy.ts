// Rules for files the Browser panel saves by itself: safe names, which file
// types still wait for the user, how much one tab may save automatically, a
// unique name that can never overwrite, and the Windows mark-of-the-web.
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

// File types that can run code, or start something that can, when opened.
// The cleaned name is checked, and every dot-separated part counts, so
// "invoice.exe.txt" and "report.pdf.exe" both wait for the user.
const RISKY_EXTENSIONS = new Set([
	"exe", "msi", "msp", "mst", "bat", "cmd", "com", "pif", "scr", "cpl", "msc", "gadget",
	"ps1", "ps1xml", "ps2", "ps2xml", "psc1", "psc2", "psm1", "psd1", "vbs", "vbe", "js", "jse", "mjs", "cjs",
	"wsf", "wsh", "ws", "hta", "lnk", "url", "reg", "inf", "ins", "isp", "job", "jar", "jnlp",
	"iso", "img", "vhd", "vhdx", "dll", "ocx", "sys", "xll", "wll", "application", "appref-ms",
	"appx", "appxbundle", "msix", "msixbundle", "chm", "hlp", "sh", "bash", "zsh", "command", "desktop",
	"py", "pyw", "pyc", "pl", "rb", "dmg", "pkg", "app", "apk", "deb", "rpm",
	"docm", "dotm", "xlsm", "xltm", "xlam", "pptm", "potm", "ppam", "sldm",
	// Windows shell and search shortcuts, themes, diagnostic and web packages,
	// legacy script and database formats, and other files that launch something.
	"settingcontent-ms", "library-ms", "search-ms", "searchconnector-ms", "scf", "theme", "themepack",
	"deskthemepack", "diagcab", "diagcfg", "diagpkg", "xbap", "vb", "wsc", "sct", "slk", "iqy", "rqy", "dqy",
	"oqy", "website", "rdp", "ade", "adp", "mda", "mde", "accde", "csh", "ksh", "udl", "cab",
]);

const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu;
const MAX_NAME_LENGTH = 120;
const MAX_EXTENSION_LENGTH = 24;

function cleanSegment(value: string, maxLength: number): string {
	let name = value
		.normalize("NFC")
		.replace(CONTROL_CHARACTERS, "")
		// ":" starts an NTFS alternate data stream (name.txt:stream, ::$DATA).
		.replace(/[<>:"|?*]/g, "_")
		.trim()
		.replace(/[. ]+$/u, "");
	if (!name || /^\.+$/.test(name)) return "";
	if (RESERVED_WINDOWS_NAMES.test(name.split(".")[0] ?? "")) name = `_${name}`;
	if (name.length > maxLength) {
		const parsed = path.parse(name);
		const extension = parsed.ext.slice(0, MAX_EXTENSION_LENGTH);
		name = `${parsed.name.slice(0, Math.max(1, maxLength - extension.length))}${extension}`;
	}
	return name;
}

/** A name that is safe to create in a folder: no path, no tricks, never empty. */
export function cleanDownloadFileName(value: string): string {
	// Both separators, whatever the platform: a page can send either.
	const last = value.split(/[\\/]/u).pop() ?? "";
	return cleanSegment(last, MAX_NAME_LENGTH) || "download";
}

/** One folder name for a project, from its display name. */
export function cleanFolderName(value: string): string {
	return cleanSegment(value.split(/[\\/]/u).join(" "), 80).replace(/^\.+/u, "") || "project";
}

/** Whether a (cleaned) name has a type that can run code. */
export function isRiskyDownloadName(fileName: string): boolean {
	const parts = fileName.toLowerCase().split(".");
	return parts.slice(1).some((part) => RISKY_EXTENSIONS.has(part.trim()));
}

/** Host only: a full download URL (path, query, credentials) is never kept. */
export function downloadHost(url: string): string {
	try {
		const parsed = new URL(url);
		if (parsed.protocol === "blob:" || parsed.protocol === "filesystem:") return new URL(parsed.pathname).host;
		if (parsed.protocol === "data:") return "";
		return parsed.host;
	} catch {
		return "";
	}
}

export function isInsideDirectory(directory: string, candidate: string): boolean {
	const relative = path.relative(path.resolve(directory), path.resolve(candidate));
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function isSameDirectory(a: string, b: string): boolean {
	return path.relative(path.resolve(a), path.resolve(b)) === "";
}

/** Whether the folder, or a parent of it, is a git working tree. */
export function isInsideGitWorktree(directory: string): boolean {
	let current = path.resolve(directory);
	for (;;) {
		if (existsSync(path.join(current, ".git"))) return true;
		const parent = path.dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

export type FolderCheck = { ok: true; folder: string } | { ok: false; error: string };

/** A folder the user picked: absolute, and one this app can really write to. */
export function validateDownloadFolder(value: unknown): FolderCheck {
	if (typeof value !== "string" || !value.trim()) return { ok: false, error: "Choose a folder." };
	const raw = value.trim();
	if (!path.isAbsolute(raw)) return { ok: false, error: "The folder must be a full path, for example C:\\Users\\you\\Downloads." };
	// "\\?\" and device paths skip the checks Windows does on normal paths.
	if (/^[\\/]{2}[?.][\\/]/u.test(raw)) return { ok: false, error: "This kind of folder path is not supported." };
	const folder = path.resolve(raw);
	try {
		mkdirSync(folder, { recursive: true });
		if (!lstatSync(folder).isDirectory()) return { ok: false, error: "That path is not a folder." };
		const probe = path.join(folder, `.ao-write-test-${process.pid}-${Date.now()}`);
		writeFileSync(probe, "", { flag: "wx" });
		unlinkSync(probe);
	} catch {
		return { ok: false, error: "Ayo cannot write to that folder. Choose another one." };
	}
	return { ok: true, folder };
}

/**
 * Creates an empty file under a name that did not exist, in one step ("wx"
 * fails when anything is already there), so a file that appears between
 * checking and writing is never overwritten. Chromium then replaces this empty
 * placeholder with the download.
 */
export function createUniqueFile(directory: string, fileName: string, unavailable: ReadonlySet<string>): string {
	const parsed = path.parse(fileName);
	for (let suffix = 0; suffix < 10_000; suffix += 1) {
		const candidate = path.join(directory, suffix === 0 ? fileName : `${parsed.name} (${suffix})${parsed.ext}`);
		if (unavailable.has(candidate.toLowerCase())) continue;
		try {
			closeSync(openSync(candidate, "wx", 0o600));
			return candidate;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw error;
		}
	}
	throw new Error("No free file name");
}

/** Removes the empty placeholder of a download that never wrote anything. */
/**
 * Makes sure the empty file a download will be written into exists again before
 * it resumes (it is removed when the download is interrupted). False when
 * another program put a real file there meanwhile: resuming would replace it.
 */
export function reclaimPlaceholder(filePath: string): boolean {
	try {
		closeSync(openSync(filePath, "wx", 0o600));
		return true;
	} catch {
		try {
			const stat = lstatSync(filePath);
			return stat.isFile() && stat.size === 0;
		} catch {
			return false;
		}
	}
}

export function removeEmptyPlaceholder(filePath: string): void {
	try {
		const stat = lstatSync(filePath);
		if (stat.isFile() && stat.size === 0) unlinkSync(filePath);
	} catch {
		// Already gone.
	}
}

/**
 * Windows marks a downloaded file with a ":Zone.Identifier" stream (zone 3,
 * the internet), which is why SmartScreen and Office protected view check it.
 * Chromium writes it after a download finishes; this checks that it is there
 * and writes it when it is not. Other platforms have no such stream.
 */
export function ensureMarkOfTheWeb(filePath: string, platform: NodeJS.Platform = process.platform): "present" | "added" | "failed" | "notApplicable" {
	if (platform !== "win32") return "notApplicable";
	// Writing a stream of a file that does not exist would create that file.
	if (!existsSync(filePath)) return "failed";
	const stream = `${filePath}:Zone.Identifier`;
	try {
		if (/ZoneId=3/iu.test(readFileSync(stream, "utf8"))) return "present";
	} catch {
		// No stream yet.
	}
	try {
		writeFileSync(stream, "[ZoneTransfer]\r\nZoneId=3\r\n");
		return "added";
	} catch {
		return "failed";
	}
}

export const AUTO_SAVE_LIMITS = {
	// Per tab: how many files in a short time, how many bytes in a longer time,
	// and how large one file may be, before the user has to approve.
	filesPerWindow: 10,
	filesWindowMs: 60_000,
	bytesPerWindow: 2 * 1024 ** 3,
	bytesWindowMs: 10 * 60_000,
	bytesPerFile: 1024 ** 3,
	// Per session, on top of the tab limits: a page can open popups and new tabs,
	// and each of them would otherwise start with a fresh allowance.
	sessionFilesPerWindow: 30,
	sessionBytesPerWindow: 4 * 1024 ** 3,
} as const;

export type AutoSaveRefusal = "too-many" | "too-large";

type Scope = { files: number[]; bytes: Array<{ at: number; size: number }> };

/** Counts what each tab and session saved lately, so a page in a loop cannot fill the disk. */
export function createAutoSaveLimiter(limits: typeof AUTO_SAVE_LIMITS = AUTO_SAVE_LIMITS) {
	const scopes = new Map<string, Scope>();
	const scopeFor = (key: string, now: number): Scope => {
		const scope = scopes.get(key) ?? { files: [], bytes: [] };
		scope.files = scope.files.filter((at) => now - at < limits.filesWindowMs);
		scope.bytes = scope.bytes.filter((entry) => now - entry.at < limits.bytesWindowMs);
		scopes.set(key, scope);
		return scope;
	};
	const sum = (scope: Scope) => scope.bytes.reduce((total, entry) => total + entry.size, 0);
	return {
		/**
		 * Claims one save for a tab, and for its session when one is given. `size`
		 * is 0 when the size is not known yet. Nothing is claimed when it refuses.
		 */
		acquire(tab: string, now: number, size: number, session?: string): AutoSaveRefusal | undefined {
			const tabScope = scopeFor(`tab:${tab}`, now);
			const sessionScope = session ? scopeFor(`session:${session}`, now) : undefined;
			if (tabScope.files.length >= limits.filesPerWindow) return "too-many";
			if (sessionScope && sessionScope.files.length >= limits.sessionFilesPerWindow) return "too-many";
			if (size > limits.bytesPerFile) return "too-large";
			if (sum(tabScope) + size > limits.bytesPerWindow) return "too-large";
			if (sessionScope && sum(sessionScope) + size > limits.sessionBytesPerWindow) return "too-large";
			for (const scope of [tabScope, sessionScope]) {
				if (!scope) continue;
				scope.files.push(now);
				if (size > 0) scope.bytes.push({ at: now, size });
			}
			return undefined;
		},
		/** Gives back a claim whose download never started. */
		release(tab: string, now: number, size: number, session?: string): void {
			for (const key of [`tab:${tab}`, session ? `session:${session}` : undefined]) {
				const scope = key ? scopes.get(key) : undefined;
				if (!scope) continue;
				const index = scope.files.lastIndexOf(now);
				if (index >= 0) scope.files.splice(index, 1);
				const sizeIndex = size > 0 ? scope.bytes.map((entry) => entry.at === now && entry.size === size).lastIndexOf(true) : -1;
				if (sizeIndex >= 0) scope.bytes.splice(sizeIndex, 1);
			}
		},
		/** Adds bytes of a file whose size was not known when it started. */
		addBytes(tab: string, now: number, size: number, session?: string): void {
			if (size <= 0) return;
			for (const key of [`tab:${tab}`, session ? `session:${session}` : undefined]) {
				if (key) scopeFor(key, now).bytes.push({ at: now, size });
			}
		},
		forget(tab: string): void {
			scopes.delete(`tab:${tab}`);
		},
		maxFileBytes: limits.bytesPerFile,
	};
}

export type AutoSaveLimiter = ReturnType<typeof createAutoSaveLimiter>;
