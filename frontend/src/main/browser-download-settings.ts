// Where the Browser panel saves a project's downloads, and whether it asks
// first. Only the app's own windows may change this (an IPC call from the shell
// renderer); no CLI action, page or agent can. The file lives under ~/.ao next
// to the other desktop app state, not in the project config the daemon API
// edits, because any local program can write to that API.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BrowserDownloadProjectSettings } from "../shared/browser-downloads";
import { cleanFolderName, isInsideDirectory, isInsideGitWorktree, isSameDirectory, validateDownloadFolder } from "./browser-download-policy";

type StoredProject = { folder?: string; askFirst?: boolean };

export type DownloadTarget =
	| { mode: "auto"; folder: string; projectId?: string }
	| { mode: "ask"; reason: "ask-first" | "no-folder" };

export type BrowserDownloadSettingsOptions = {
	filePath: string;
	// The Windows Downloads folder (app.getPath("downloads")).
	downloadsRoot: string;
};

const MAX_KNOWN_FOLDERS = 200;

export function createBrowserDownloadSettings(options: BrowserDownloadSettingsOptions) {
	const projects = new Map<string, StoredProject>();
	const knownFolders: string[] = [];

	try {
		const parsed = JSON.parse(readFileSync(options.filePath, "utf8")) as { projects?: unknown; knownFolders?: unknown };
		if (parsed && typeof parsed === "object") {
			if (parsed.projects && typeof parsed.projects === "object") {
				for (const [id, value] of Object.entries(parsed.projects as Record<string, StoredProject>)) {
					if (!value || typeof value !== "object") continue;
					const entry: StoredProject = {};
					if (typeof value.folder === "string" && path.isAbsolute(value.folder)) entry.folder = value.folder;
					if (value.askFirst === true) entry.askFirst = true;
					projects.set(id, entry);
				}
			}
			if (Array.isArray(parsed.knownFolders)) {
				for (const folder of parsed.knownFolders) if (typeof folder === "string" && path.isAbsolute(folder)) knownFolders.push(folder);
			}
		}
	} catch {
		// A missing or damaged file means the defaults.
	}

	const persist = (): void => {
		mkdirSync(path.dirname(options.filePath), { recursive: true });
		const temporaryPath = `${options.filePath}.tmp`;
		writeFileSync(temporaryPath, JSON.stringify({ version: 1, projects: Object.fromEntries(projects), knownFolders }), { encoding: "utf8", mode: 0o600 });
		renameSync(temporaryPath, options.filePath);
	};
	const ayoRoot = (): string => path.join(options.downloadsRoot, "Ayo");
	const defaultFolder = (project?: { name: string }): string =>
		project ? path.join(ayoRoot(), cleanFolderName(project.name)) : ayoRoot();
	const remember = (folder: string): void => {
		if (knownFolders.some((known) => isSameDirectory(known, folder))) return;
		knownFolders.push(folder);
		if (knownFolders.length > MAX_KNOWN_FOLDERS) knownFolders.splice(0, knownFolders.length - MAX_KNOWN_FOLDERS);
		try {
			persist();
		} catch {
			// A settings write failure must not stop a download.
		}
	};

	return {
		/** What to do with a download from this project, decided without waiting. */
		resolve(project?: { id: string; name: string }): DownloadTarget {
			const stored = project ? projects.get(project.id) : undefined;
			if (stored?.askFirst) return { mode: "ask", reason: "ask-first" };
			if (stored?.folder) return { mode: "auto", folder: stored.folder, projectId: project?.id };
			const folder = defaultFolder(project);
			// Never save by itself into a git working tree: an agent could commit it.
			if (isInsideGitWorktree(folder)) return { mode: "ask", reason: "no-folder" };
			return { mode: "auto", folder, projectId: project?.id };
		},
		/**
		 * Where a download goes after the user allowed it. The "ask first" switch
		 * does not matter any more, but the default folder is still never inside
		 * a git working tree: null then means the old Downloads folder.
		 */
		approvedFolder(project?: { id: string; name: string }): string | null {
			const stored = project ? projects.get(project.id) : undefined;
			if (stored?.folder) return stored.folder;
			const folder = defaultFolder(project);
			return isInsideGitWorktree(folder) ? null : folder;
		},
		get(project: { id: string; name: string }): BrowserDownloadProjectSettings {
			const stored = projects.get(project.id);
			const resolved = this.resolve(project);
			return {
				projectId: project.id,
				folder: stored?.folder ?? null,
				defaultFolder: defaultFolder(project),
				effectiveFolder: resolved.mode === "auto" ? resolved.folder : null,
				askFirst: stored?.askFirst === true,
			};
		},
		/** Applies the user's change. Throws a message fit for the settings page. */
		set(input: { projectId: string; projectName: string; folder?: string | null; askFirst?: boolean }): BrowserDownloadProjectSettings {
			if (typeof input.projectId !== "string" || !input.projectId.trim()) throw new Error("Unknown project.");
			const next: StoredProject = { ...projects.get(input.projectId) };
			if (input.folder === null) delete next.folder;
			else if (input.folder !== undefined) {
				const checked = validateDownloadFolder(input.folder);
				if (!checked.ok) throw new Error(checked.error);
				next.folder = checked.folder;
				remember(checked.folder);
			}
			if (input.askFirst !== undefined) {
				if (input.askFirst) next.askFirst = true;
				else delete next.askFirst;
			}
			if (next.folder === undefined && next.askFirst === undefined) projects.delete(input.projectId);
			else projects.set(input.projectId, next);
			persist();
			return this.get({ id: input.projectId, name: input.projectName });
		},
		/** A folder a download was saved in, kept so its history rows stay usable. */
		remember,
		/**
		 * Whether a file under this folder may be shown or deleted from a history
		 * row: the old Downloads folder, anything under Downloads\Ayo, or a folder
		 * the app has saved into before.
		 */
		isKnownFolder(folder: string, legacyDirectory: string): boolean {
			if (isSameDirectory(folder, legacyDirectory) || isSameDirectory(folder, ayoRoot()) || isInsideDirectory(ayoRoot(), folder)) return true;
			return knownFolders.some((known) => isSameDirectory(known, folder));
		},
	};
}

export type BrowserDownloadSettings = ReturnType<typeof createBrowserDownloadSettings>;
