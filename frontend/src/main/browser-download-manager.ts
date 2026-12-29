import type { DownloadItem, Session, WebContents } from "electron";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
	BrowserAgentDownload,
	BrowserDownload,
	BrowserDownloadActionInput,
	BrowserDownloadReason,
	BrowserDownloadsState,
} from "../shared/browser-downloads";
import {
	cleanDownloadFileName,
	createAutoSaveLimiter,
	reclaimPlaceholder,
	createUniqueFile,
	downloadHost,
	ensureMarkOfTheWeb,
	isInsideDirectory,
	isRiskyDownloadName,
	isSameDirectory,
	removeEmptyPlaceholder,
} from "./browser-download-policy";
import type { BrowserDownloadSettings } from "./browser-download-settings";

type DownloadItemLike = Pick<
	DownloadItem,
	| "cancel"
	| "getFilename"
	| "getURL"
	| "getURLChain"
	| "getReceivedBytes"
	| "getTotalBytes"
	| "isPaused"
	| "on"
	| "once"
	| "removeListener"
	| "pause"
	| "canResume"
	| "resume"
	| "setSavePath"
>;

type DownloadSessionLike = Pick<Session, "on" | "removeListener" | "downloadURL">;
type DownloadWebContentsLike = Pick<WebContents, "downloadURL" | "isDestroyed"> & { id?: number };
type DownloadEventLike = { preventDefault: () => void };

// Who a tab belongs to: the Ayo session whose Browser panel it is in, and that
// session's project (which decides the folder).
export type DownloadOwner = {
	sessionId: string;
	project?: { id: string; name: string };
	// The session's project could not be looked up (yet). Its settings are not
	// known, so nothing is saved by itself.
	projectUnknown?: boolean;
};

// A blocked download keeps only what is needed to request it again after the
// user allows it. Nothing has been written to disk for it.
type BlockedRequest = {
	url: string;
	session: DownloadSessionLike;
	webContents?: DownloadWebContentsLike;
	owner?: DownloadOwner;
};

type DownloadShell = {
	openPath: (filePath: string) => Promise<string>;
	showItemInFolder: (filePath: string) => void;
	trashItem: (filePath: string) => Promise<void>;
};

type StoredDownload = Omit<BrowserDownload, "fileRemovable" | "folderName"> & {
	savePath: string;
	superseded?: boolean;
	// The Ayo session that owns the download. The CLI only ever lists its own.
	ownerSessionId?: string;
	projectId?: string;
	// The folder the file was saved in; history rows are checked against it.
	rootDir?: string;
	// Plain words for a download that failed, shown to the agent.
	failure?: string;
	markOfTheWeb?: string;
};

type BrowserDownloadManagerOptions = {
	// The Windows Downloads folder: where downloads went before projects had
	// their own, and where rows saved there still resolve.
	downloadsDirectory: string;
	historyPath: string;
	shell: DownloadShell;
	notify: (state: BrowserDownloadsState) => void;
	now?: () => number;
	createId?: () => string;
	// Together these turn on saving by itself. Without them every download
	// waits for the user, as it always did.
	settings?: BrowserDownloadSettings;
	ownerOf?: (webContents: DownloadWebContentsLike | undefined) => DownloadOwner | undefined;
	platform?: NodeJS.Platform;
};

const MAX_DOWNLOAD_HISTORY = 200;
// Blocked requests are capped on their own so a page or agent loop that keeps
// requesting files can never push real downloads out of the history.
const MAX_BLOCKED_DOWNLOADS = 20;
const DOWNLOAD_DESTINATION_ERROR = "Could not prepare the Downloads folder.";
const DOWNLOAD_DELETE_ERROR = "Could not delete the downloaded file.";
const DOWNLOAD_RESUME_BLOCKED_ERROR = "A file with this name appeared in the folder, so the download was not resumed. Download it again.";
const DOWNLOAD_UNAVAILABLE_ERROR = "This download is no longer available. Open the link again.";
// How long an explicit approval waits for Chromium to request the file again.
const DOWNLOAD_APPROVAL_TTL_MS = 60_000;

function requestedURL(item: DownloadItemLike): string {
	return item.getURLChain()[0] || item.getURL();
}

function publicDownload(download: StoredDownload): BrowserDownload {
	const { savePath, superseded, ownerSessionId, projectId, rootDir, failure, markOfTheWeb, ...safe } = download;
	void ownerSessionId; void projectId; void failure; void markOfTheWeb;
	return {
		...safe,
		...(rootDir && download.status !== "blocked" ? { folderName: path.basename(rootDir) } : {}),
		fileRemovable: download.status === "completed" && superseded !== true && existsSync(savePath),
	};
}

const INTERRUPTED_MESSAGE = "The download did not finish: the server stopped sending the file or refused the request.";

const REASON_TEXT: Record<BrowserDownloadReason, string> = {
	"risky-type": "This type of file can run code, so it waits for the user to allow it in the Downloads list.",
	"too-many": "This tab started many downloads in a short time, so this one waits for the user to allow it.",
	"too-large": "This file is large, or this tab downloaded a lot lately, so it waits for the user to allow it.",
	"ask-first": "This project is set to ask before saving a download, so it waits for the user to allow it.",
	"no-folder": "No safe folder is set for this project, so the download waits for the user to allow it.",
};

// Expects newest first, and keeps the newest of each kind.
function withinLimits(downloads: StoredDownload[]): StoredDownload[] {
	let blocked = 0;
	let history = 0;
	return downloads.filter((download) =>
		download.status === "blocked" ? ++blocked <= MAX_BLOCKED_DOWNLOADS : ++history <= MAX_DOWNLOAD_HISTORY);
}

function isStoredDownload(value: unknown): value is StoredDownload {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const item = value as Partial<StoredDownload>;
	return (
		typeof item.id === "string" &&
		typeof item.fileName === "string" &&
		typeof item.savePath === "string" &&
		typeof item.receivedBytes === "number" &&
		typeof item.totalBytes === "number" &&
		typeof item.startedAt === "number" &&
		typeof item.updatedAt === "number" &&
		["progressing", "paused", "completed", "cancelled", "interrupted"].includes(item.status ?? "")
	);
}

export type BrowserDownloadManager = ReturnType<typeof createBrowserDownloadManager>;

export function createBrowserDownloadManager(options: BrowserDownloadManagerOptions) {
	const attachedSessions = new Map<
		DownloadSessionLike,
		(event: DownloadEventLike, item: DownloadItem, webContents?: DownloadWebContentsLike | null) => void
	>();
	const blockedRequests = new Map<string, BlockedRequest>();
	// An approval belongs to the browser context that will request the file
	// again: the session, and the tab when the request is replayed through one.
	const approvals = new Map<string, {
		url: string;
		session: DownloadSessionLike;
		webContents?: DownloadWebContentsLike;
		expiresAt: number;
	}>();
	const activeItems = new Map<string, DownloadItemLike>();
	const activeItemListeners = new Map<string, {
		item: DownloadItemLike;
		updated: (event: unknown, state: "progressing" | "interrupted") => void;
		done: (event: unknown, state: "completed" | "cancelled" | "interrupted") => void;
	}>();
	const reservedPaths = new Set<string>();
	const removingItems = new Set<string>();
	// The last time (per Ayo session) the agent did something in its browser:
	// "wait --download" only looks at downloads that began after it.
	const lastActionAt = new Map<string, number>();
	const limiter = createAutoSaveLimiter();
	const platform = options.platform ?? process.platform;
	const clock = (): number => (options.now ?? Date.now)();
	let ownerOf = options.ownerOf;
	let disposed = false;
	let downloads: StoredDownload[] = [];
	let error = "";

	// A row's file belongs to the folder it was saved in. That folder has to be
	// one the app saved into (the old Downloads folder, Downloads\Ayo, or a
	// project folder the user chose), and the file has to be inside it, so a
	// row can never lead to deleting or opening something elsewhere.
	const rowRoot = (download: Pick<StoredDownload, "rootDir">): string => download.rootDir ?? options.downloadsDirectory;
	const fileBelongsToRow = (download: Pick<StoredDownload, "rootDir" | "savePath">): boolean => {
		const root = rowRoot(download);
		const knownRoot = isSameDirectory(root, options.downloadsDirectory) ||
			(options.settings?.isKnownFolder(root, options.downloadsDirectory) ?? false);
		return knownRoot && isInsideDirectory(root, download.savePath);
	};

	try {
		const parsed = JSON.parse(readFileSync(options.historyPath, "utf8")) as unknown;
		if (Array.isArray(parsed)) {
			const seenPaths = new Set<string>();
			downloads = parsed
				.filter((download): download is StoredDownload =>
					isStoredDownload(download) && fileBelongsToRow(download))
				.map((download) => {
					const key = download.savePath;
					const superseded = download.superseded === true || seenPaths.has(key);
					seenPaths.add(key);
					return {
						...download,
						superseded,
						fileName: path.basename(download.savePath),
						status: download.status === "progressing" || download.status === "paused" ? "interrupted" : download.status,
						active: false,
						resumable: false,
					};
				});
		}
	} catch {
		// A missing or malformed optional history file starts with an empty list.
	}

	const state = (): BrowserDownloadsState => ({
		downloads: downloads.map(publicDownload),
		...(error ? { error } : {}),
	});
	const persist = (): void => {
		mkdirSync(path.dirname(options.historyPath), { recursive: true });
		const temporaryPath = `${options.historyPath}.tmp`;
		// Blocked requests cannot be replayed after a restart, so they are not history.
		const history = downloads.filter((download) => download.status !== "blocked");
		writeFileSync(temporaryPath, JSON.stringify(history), { encoding: "utf8", mode: 0o600 });
		renameSync(temporaryPath, options.historyPath);
	};
	const publish = (persistState = false): BrowserDownloadsState => {
		if (persistState) {
			try {
				persist();
			} catch {
				// A history write failure must not abort Chromium's file transfer.
			}
		}
		const next = state();
		if (!disposed) {
			try {
				options.notify(next);
			} catch {
				// A window can disappear while an Electron download event is being
				// dispatched. Notification failure must not block other listeners.
			}
		}
		return next;
	};
	const updateItem = (id: string, item: DownloadItemLike, status?: StoredDownload["status"]): void => {
		downloads = downloads.map<StoredDownload>((download) =>
			download.id === id
				? {
						...download,
						receivedBytes: Math.max(0, item.getReceivedBytes()),
						totalBytes: Math.max(0, item.getTotalBytes()),
						status: status ?? (item.isPaused() ? "paused" : "progressing"),
						active: activeItems.has(id),
						resumable: status === "interrupted" && activeItems.has(id) && item.canResume(),
						updatedAt: (options.now ?? Date.now)(),
					}
				: download,
		);
	};

	const takeApproval = (
		item: DownloadItemLike,
		session: DownloadSessionLike,
		webContents?: DownloadWebContentsLike,
	): string | undefined => {
		const now = (options.now ?? Date.now)();
		// Only the URL the request started from counts. A request that merely
		// redirects through an approved URL must not use up that approval.
		const url = requestedURL(item);
		let approvedId: string | undefined;
		for (const [id, approval] of approvals) {
			if (approval.expiresAt < now) approvals.delete(id);
			else if (
				!approvedId &&
				approval.url === url &&
				approval.session === session &&
				// Strict: an approval replayed through the session has no tab, and
				// must not be used by a live tab asking for the same URL.
				approval.webContents === webContents
			) approvedId = id;
		}
		if (approvedId) approvals.delete(approvedId);
		return approvedId;
	};

	// Pages, redirects, and agent-driven navigation can all start a download
	// without the user asking for one. Nothing is saved until the user allows it.
	const block = (
		event: DownloadEventLike,
		item: DownloadItemLike,
		session: DownloadSessionLike,
		webContents: DownloadWebContentsLike | undefined,
		reason: BrowserDownloadReason,
		owner: DownloadOwner | undefined,
	): void => {
		event.preventDefault();
		const url = requestedURL(item);
		const now = clock();
		// Only a repeat from the same tab is the same request. Another profile or
		// tab asking for this URL gets its own row, so the file a row shows is
		// always the one that row's Download fetches.
		const existing = [...blockedRequests].find(([, request]) =>
			request.url === url && request.session === session && request.webContents === webContents)?.[0];
		if (existing) {
			downloads = downloads.map((download) => download.id === existing ? { ...download, reason, updatedAt: now } : download);
			publish();
			return;
		}
		const id = (options.createId ?? randomUUID)();
		blockedRequests.set(id, { url, session, webContents, owner });
		const download: StoredDownload = {
			id,
			fileName: cleanDownloadFileName(item.getFilename()),
			savePath: "",
			source: downloadHost(url),
			reason,
			...(owner ? { ownerSessionId: owner.sessionId } : {}),
			...(owner?.project ? { projectId: owner.project.id } : {}),
			receivedBytes: 0,
			totalBytes: Math.max(0, item.getTotalBytes()),
			status: "blocked",
			active: false,
			resumable: false,
			startedAt: now,
			updatedAt: now,
		};
		downloads = withinLimits([download, ...downloads]);
		for (const blockedId of blockedRequests.keys()) {
			if (!downloads.some((candidate) => candidate.id === blockedId)) {
				blockedRequests.delete(blockedId);
				approvals.delete(blockedId);
			}
		}
		publish();
	};

	type StartOptions = {
		id: string;
		fileName: string;
		folder: string;
		source?: string;
		owner?: DownloadOwner;
		// Set when the app is saving by itself, so a file that turns out to be
		// larger than allowed can be put back to wait for the user.
		auto?: { session: DownloadSessionLike; webContents?: DownloadWebContentsLike; tabKey: string; sizeKnown: boolean };
	};

	// Gives the download its file and starts tracking it. The same request
	// Chromium made keeps going, so a POST, a one-time link or a blob works.
	const start = (item: DownloadItemLike, startOptions: StartOptions): boolean => {
		const { id, fileName, folder, source, owner, auto } = startOptions;
		let savePath: string;
		try {
			mkdirSync(folder, { recursive: true });
			savePath = createUniqueFile(folder, fileName, reservedPaths);
			try {
				item.setSavePath(savePath);
			} catch (setSavePathError) {
				removeEmptyPlaceholder(savePath);
				throw setSavePathError;
			}
		} catch {
			if (!auto) {
				try {
					item.cancel();
				} catch {
					// The destination failure remains the useful error for the user.
				}
				error = DOWNLOAD_DESTINATION_ERROR;
				publish();
			}
			return false;
		}
		error = "";
		const now = clock();
		reservedPaths.add(savePath.toLowerCase());
		downloads = downloads.map((download) => download.savePath === savePath
			? { ...download, superseded: true }
			: download);
		activeItems.set(id, item);
		options.settings?.remember(folder);
		const download: StoredDownload = {
			id,
			fileName: path.basename(savePath),
			savePath,
			rootDir: folder,
			...(source ? { source } : {}),
			...(owner ? { ownerSessionId: owner.sessionId } : {}),
			...(owner?.project ? { projectId: owner.project.id } : {}),
			receivedBytes: Math.max(0, item.getReceivedBytes()),
			totalBytes: Math.max(0, item.getTotalBytes()),
			status: "progressing",
			active: true,
			resumable: false,
			startedAt: now,
			updatedAt: now,
		};
		downloads = withinLimits([download, ...downloads]);
		publish(true);
		let tooLarge = false;
		const updated = (_event: unknown, updateState: "progressing" | "interrupted") => {
			// An interrupted download can stay resumable for a long time, and Chromium
			// keeps what it received in its own temporary file, so the empty file made
			// for it is not left behind in the folder.
			if (updateState === "interrupted") removeEmptyPlaceholder(savePath);
			// A file whose size was not announced is checked while it arrives.
			if (auto && !auto.sizeKnown && !tooLarge && item.getReceivedBytes() > limiter.maxFileBytes) {
				tooLarge = true;
				item.cancel();
			}
			updateItem(id, item, updateState === "interrupted" ? "interrupted" : undefined);
			publish();
		};
		const done = (_event: unknown, doneState: "completed" | "cancelled" | "interrupted") => {
			activeItems.delete(id);
			activeItemListeners.delete(id);
			reservedPaths.delete(savePath.toLowerCase());
			updateItem(id, item, doneState);
			if (doneState !== "completed") removeEmptyPlaceholder(savePath);
			if (tooLarge && auto) {
				// Too large for saving by itself: it waits for the user instead.
				downloads = downloads.filter((candidate) => candidate.id !== id);
				block({ preventDefault: () => undefined }, item, auto.session, auto.webContents, "too-large", owner);
				publish(true);
				return;
			}
			const markOfTheWeb = doneState === "completed" ? ensureMarkOfTheWeb(savePath, platform) : undefined;
			if (doneState === "completed" && auto && !auto.sizeKnown) limiter.addBytes(auto.tabKey, clock(), item.getReceivedBytes(), owner?.sessionId);
			const failure = doneState === "interrupted" ? INTERRUPTED_MESSAGE : doneState === "cancelled" ? "The download was cancelled." : undefined;
			downloads = downloads.map((candidate) => candidate.id === id
				? { ...candidate, ...(failure ? { failure } : {}), ...(markOfTheWeb ? { markOfTheWeb } : {}) }
				: candidate);
			publish(true);
		};
		activeItemListeners.set(id, { item, updated, done });
		item.on("updated", updated);
		item.once("done", done);
		return true;
	};

	// The user allowed a blocked download, and Chromium asked for it again.
	const begin = (item: DownloadItemLike, id: string): void => {
		// The replayed request can report a different name than the one the user
		// approved (a blob link loses its download attribute), so the approved
		// row's name is the one that is saved.
		const approved = downloads.find((download) => download.id === id);
		const owner = blockedRequests.get(id)?.owner;
		blockedRequests.delete(id);
		downloads = downloads.filter((download) => download.id !== id);
		start(item, {
			id,
			fileName: approved?.fileName ?? cleanDownloadFileName(item.getFilename()),
			folder: options.settings?.approvedFolder(owner?.project) ?? options.downloadsDirectory,
			source: approved?.source,
			owner,
		});
	};

	// A download nobody approved yet: saved by itself when the project's
	// settings, the file type and the limits all allow it, otherwise it waits.
	const decide = (
		event: DownloadEventLike,
		item: DownloadItemLike,
		session: DownloadSessionLike,
		tab: DownloadWebContentsLike | undefined,
	): void => {
		const owner = ownerOf?.(tab);
		const settings = options.settings;
		if (!settings || !owner) return block(event, item, session, tab, "ask-first", owner);
		// Fail closed: the project's own choice (a folder, or asking first) cannot be read.
		if (owner.projectUnknown) return block(event, item, session, tab, "no-folder", owner);
		const target = settings.resolve(owner.project);
		if (target.mode === "ask") return block(event, item, session, tab, target.reason, owner);
		const fileName = cleanDownloadFileName(item.getFilename());
		if (isRiskyDownloadName(fileName)) return block(event, item, session, tab, "risky-type", owner);
		const tabKey = `${owner.sessionId}:${tab?.id ?? 0}`;
		const totalBytes = Math.max(0, item.getTotalBytes());
		const claimedAt = clock();
		const refusal = limiter.acquire(tabKey, claimedAt, totalBytes, owner.sessionId);
		if (refusal) return block(event, item, session, tab, refusal, owner);
		const saved = start(item, {
			id: (options.createId ?? randomUUID)(),
			fileName,
			folder: target.folder,
			source: downloadHost(requestedURL(item)),
			owner,
			auto: { session, webContents: tab, tabKey, sizeKnown: totalBytes > 0 },
		});
		if (!saved) {
			limiter.release(tabKey, claimedAt, totalBytes, owner.sessionId);
			block(event, item, session, tab, "no-folder", owner);
		}
	};

	const agentStatus = (download: StoredDownload): BrowserAgentDownload["status"] =>
		download.status === "blocked" ? "waiting"
			: download.status === "progressing" || download.status === "paused" ? "downloading"
			: download.status === "completed" ? "completed"
			: download.status === "cancelled" ? "cancelled"
			: "failed";
	const agentDownload = (download: StoredDownload): BrowserAgentDownload => {
		const hasFile = download.status === "completed" || download.status === "progressing" || download.status === "paused";
		const reason = download.status === "blocked" && download.reason ? REASON_TEXT[download.reason] : download.failure;
		return {
			id: download.id,
			file: download.fileName,
			path: hasFile ? download.savePath : "",
			size: download.status === "completed" ? download.receivedBytes : Math.max(download.totalBytes, download.receivedBytes),
			status: agentStatus(download),
			...(reason ? { reason } : {}),
			...(download.source ? { host: download.source } : {}),
		};
	};
	const downloadError = (code: string, message: string): Error => Object.assign(new Error(message), { code });
	const ownDownloads = (sessionId: string): StoredDownload[] =>
		downloads.filter((download) => download.ownerSessionId === sessionId);

	return {
		attach(session: DownloadSessionLike | undefined): void {
			if (!session || disposed || attachedSessions.has(session)) return;
			const listener = (event: DownloadEventLike, item: DownloadItem, webContents?: DownloadWebContentsLike | null) => {
				// Electron reports a session-level request with a null WebContents.
				const tab = webContents ?? undefined;
				const approvedId = takeApproval(item, session, tab);
				if (approvedId) begin(item, approvedId);
				else decide(event, item, session, tab);
			};
			attachedSessions.set(session, listener);
			session.on("will-download", listener);
		},
		dispose(): void {
			if (disposed) return;
			disposed = true;
			for (const [session, listener] of attachedSessions) {
				session.removeListener("will-download", listener);
			}
			attachedSessions.clear();
			for (const { item, updated, done } of activeItemListeners.values()) {
				item.removeListener("updated", updated);
				item.removeListener("done", done);
			}
			activeItemListeners.clear();
			activeItems.clear();
			reservedPaths.clear();
			blockedRequests.clear();
			approvals.clear();
			try {
				// Observers (wake policy) must learn that nothing is tracked any more;
				// otherwise they keep treating the last progressing download as live.
				options.notify({ downloads: [] });
			} catch {
				// The window may already be gone.
			}
		},
		list: state,
		// The browser host says which Ayo session (and project) a tab belongs to.
		setOwnerResolver(resolver: typeof ownerOf): void {
			ownerOf = resolver;
		},
		// The agent's view: only this Ayo session's own downloads, oldest first.
		listForSession(sessionId: string): BrowserAgentDownload[] {
			return ownDownloads(sessionId).slice().reverse().map(agentDownload);
		},
		// Called when the agent does something in its browser. Downloads that
		// begin after this belong to that action.
		markAction(sessionId: string): number {
			const now = clock();
			lastActionAt.set(sessionId, now);
			return now;
		},
		startedSince(sessionId: string, since: number): BrowserAgentDownload[] {
			return ownDownloads(sessionId).filter((download) => download.startedAt >= since).reverse().map(agentDownload);
		},
		// Waits for the download the last action started and returns it once the
		// file is saved. Fails in plain words when it cannot be.
		async waitForDownload(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<BrowserAgentDownload> {
			const since = lastActionAt.get(sessionId) ?? 0;
			const deadline = Date.now() + timeoutMs;
			for (;;) {
				if (signal?.aborted) throw downloadError("BROWSER_COMMAND_CANCELED", "The browser command was cancelled.");
				const latest = ownDownloads(sessionId).filter((download) => download.startedAt >= since)[0];
				if (latest?.status === "completed") return agentDownload(latest);
				if (latest?.status === "blocked") {
					throw downloadError("DOWNLOAD_WAITING_FOR_APPROVAL", `The download of ${latest.fileName} is waiting for the user's approval. ${latest.reason ? REASON_TEXT[latest.reason] : ""}`.trim());
				}
				if (latest?.status === "interrupted") throw downloadError("DOWNLOAD_FAILED", `The download of ${latest.fileName} failed. ${latest.failure ?? INTERRUPTED_MESSAGE}`);
				if (latest?.status === "cancelled") throw downloadError("DOWNLOAD_CANCELLED", `The download of ${latest.fileName} was cancelled.`);
				if (Date.now() >= deadline) {
					throw downloadError(
						latest ? "DOWNLOAD_TIMEOUT" : "DOWNLOAD_NOT_STARTED",
						latest ? `The download of ${latest.fileName} did not finish in time.` : "No download started after the last browser action.",
					);
				}
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
		},
		async action(input: BrowserDownloadActionInput): Promise<BrowserDownloadsState> {
			if (!input || typeof input.id !== "string") throw new Error("Invalid download action");
			const download = downloads.find((candidate) => candidate.id === input.id);
			if (!download) throw new Error("Download not found");
			const item = activeItems.get(input.id);
			switch (input.action) {
				case "allow": {
					const request = blockedRequests.get(input.id);
					if (download.status !== "blocked" || !request) throw new Error(DOWNLOAD_UNAVAILABLE_ERROR);
					// The tab that asked may be gone; the session then requests the file.
					const tab = request.webContents && !request.webContents.isDestroyed() ? request.webContents : undefined;
					approvals.set(input.id, {
						url: request.url,
						session: request.session,
						webContents: tab,
						expiresAt: (options.now ?? Date.now)() + DOWNLOAD_APPROVAL_TTL_MS,
					});
					try {
						if (tab) tab.downloadURL(request.url);
						else request.session.downloadURL(request.url);
					} catch {
						approvals.delete(input.id);
						throw new Error(DOWNLOAD_UNAVAILABLE_ERROR);
					}
					return state();
				}
				case "pause":
					if (!item) throw new Error("Download is no longer active");
					item.pause();
					updateItem(input.id, item, "paused");
					return publish(true);
				case "resume":
					if (!item) throw new Error("Download is no longer active");
					// The empty file was removed when the download broke off. Make it
					// again, and never resume over a file someone else put there.
					if (!reclaimPlaceholder(download.savePath)) {
						item.cancel();
						throw new Error(DOWNLOAD_RESUME_BLOCKED_ERROR);
					}
					item.resume();
					updateItem(input.id, item, "progressing");
					return publish(true);
				case "cancel":
					if (!item) throw new Error("Download is no longer active");
					item.cancel();
					return state();
				case "open": {
					if (download.status !== "completed" || !existsSync(download.savePath) || !fileBelongsToRow(download)) throw new Error("Downloaded file is unavailable");
					const error = await options.shell.openPath(download.savePath);
					if (error) throw new Error(error);
					return state();
				}
				case "show":
					if (download.status !== "completed" || !existsSync(download.savePath) || !fileBelongsToRow(download)) throw new Error("Downloaded file is unavailable");
					options.shell.showItemInFolder(download.savePath);
					return state();
				case "remove": {
					if (item) throw new Error("Active downloads cannot be removed");
					if (removingItems.has(input.id)) throw new Error("Download removal is already in progress");
					const key = download.savePath.toLowerCase();
					let reserved = false;
					removingItems.add(input.id);
					try {
						if (download.status === "completed" && download.superseded !== true && !reservedPaths.has(key) && existsSync(download.savePath)) {
							// Only inside the folder this row was saved in, never elsewhere.
							if (!fileBelongsToRow(download)) {
								throw new Error(DOWNLOAD_DELETE_ERROR);
							}
							const file = lstatSync(download.savePath);
							if (!file.isFile() && !file.isSymbolicLink()) throw new Error(DOWNLOAD_DELETE_ERROR);
							reservedPaths.add(key);
							reserved = true;
							await options.shell.trashItem(download.savePath);
						}
					} catch {
						throw new Error(DOWNLOAD_DELETE_ERROR);
					} finally {
						if (reserved) reservedPaths.delete(key);
						removingItems.delete(input.id);
					}
					blockedRequests.delete(input.id);
					approvals.delete(input.id);
					downloads = downloads.filter((candidate) => candidate.id !== input.id);
					return publish(true);
				}
				default:
					throw new Error("Unsupported download action");
			}
		},
		clear(): BrowserDownloadsState {
			downloads = downloads.filter((download) => activeItems.has(download.id));
			blockedRequests.clear();
			approvals.clear();
			return publish(true);
		},
	};
}
