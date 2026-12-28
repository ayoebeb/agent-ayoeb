// "blocked" is a download Chromium tried to start that is waiting for the user
// to allow it. No bytes have been saved for it.
export type BrowserDownloadStatus =
	| "blocked"
	| "progressing"
	| "paused"
	| "completed"
	| "cancelled"
	| "interrupted";

// Why a download waits for the user instead of saving by itself.
//   risky-type  the file type can run code
//   too-many    this tab saved many files in a short time
//   too-large   the file, or what this tab saved lately, is large
//   ask-first   the project is set to ask before saving
//   no-folder   there is no safe default folder (it would be inside a git repository)
export type BrowserDownloadReason = "risky-type" | "too-many" | "too-large" | "ask-first" | "no-folder";

export type BrowserDownload = {
	id: string;
	fileName: string;
	source?: string;
	// The folder the file was saved in (its last part), shown in the list.
	folderName?: string;
	reason?: BrowserDownloadReason;
	receivedBytes: number;
	totalBytes: number;
	status: BrowserDownloadStatus;
	active?: boolean;
	resumable?: boolean;
	fileRemovable?: boolean;
	startedAt: number;
	updatedAt: number;
};

export type BrowserDownloadsState = {
	downloads: BrowserDownload[];
	error?: string;
};

export type BrowserDownloadAction = "allow" | "pause" | "resume" | "cancel" | "open" | "show" | "remove";

export type BrowserDownloadActionInput = {
	id: string;
	action: BrowserDownloadAction;
};

// Where one project's downloads go. Changed only from the app's own settings.
export type BrowserDownloadProjectSettings = {
	projectId: string;
	// The folder the user picked, or null for the default.
	folder: string | null;
	defaultFolder: string;
	// Where files go right now; null when every download asks first.
	effectiveFolder: string | null;
	askFirst: boolean;
};

export type BrowserDownloadProjectSettingsInput = {
	projectId: string;
	projectName: string;
	// A new folder, or null to go back to the default.
	folder?: string | null;
	askFirst?: boolean;
};

// One download as the agent sees it (ao browser downloads). Only the session's
// own downloads are ever returned. `path` is empty until a file exists.
export type BrowserAgentDownload = {
	id: string;
	file: string;
	path: string;
	size: number;
	status: "waiting" | "downloading" | "completed" | "failed" | "cancelled";
	reason?: string;
	host?: string;
};
