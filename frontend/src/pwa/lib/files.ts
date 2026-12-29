import { useEffect, useState } from "react";
import type { components } from "../../api/schema";
import { isRasterImagePath, isSvgPath } from "../../renderer/lib/image-files";
import { ApiError, describeError, type Api } from "./api";

type WorkspaceFileResponse = components["schemas"]["WorkspaceFileResponse"];

/** What the viewer draws a file as. */
export type ViewKind = "image" | "svg" | "pdf" | "markdown" | "html" | "code" | "text" | "unknown";

/** A file the phone can fetch: from a session's artifact folder, or from its workspace. */
export type FileRef =
	| { source: "artifact"; sessionId: string; path: string }
	| { source: "workspace"; sessionId: string; path: string; line?: number };

/** The most the phone reads into memory for one file. The PC sends at most 50 MB anyway. */
export const MAX_FILE_BYTES = 40 * 1024 * 1024;
/** The most an image inside a message is fetched at, so a chat does not pull whole photo rolls. */
export const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;
/** The most text the viewer lays out. The rest stays in the file, which Open/Save still sends whole. */
export const MAX_TEXT_CHARS = 400_000;
/** The most text the viewer renders as a page (Markdown); a bigger file shows as plain text. */
export const MAX_MARKDOWN_CHARS = 200_000;

const CODE = /\.(c|cc|cpp|cs|css|go|h|hpp|java|js|jsx|json|jsonc|kt|lua|mjs|cjs|php|py|rb|rs|scss|sh|sql|swift|toml|ts|tsx|vue|xml|yaml|yml|zsh|bash|ps1|bat|ini|gradle|proto|graphql)$/i;
const TEXT = /\.(txt|log|csv|tsv|env|conf|cfg|gitignore|editorconfig|lock|diff|patch|rst|tex)$|(^|\/)(readme|license|changelog|dockerfile|makefile)[^/]*$/i;

/** The kind a file opens as, by its name first and the type the PC gave second. */
export function viewKindFor(path: string, mime = ""): ViewKind {
	const type = mime.toLowerCase();
	if (isSvgPath(path) || type === "image/svg+xml") return "svg";
	if (isRasterImagePath(path) || /^image\/(png|jpe?g|gif|webp|bmp|avif|apng|x-icon)$/.test(type)) return "image";
	if (/\.pdf$/i.test(path) || type === "application/pdf") return "pdf";
	if (/\.(md|markdown|mdx)$/i.test(path) || type === "text/markdown") return "markdown";
	if (/\.html?$/i.test(path) || type === "text/html") return "html";
	if (CODE.test(path) || type === "application/json" || type === "text/javascript") return "code";
	if (TEXT.test(path) || type.startsWith("text/")) return "text";
	return "unknown";
}

/** The picture type to draw an image blob as, so what the PC calls it never decides how the phone treats it. */
export function imageTypeFor(path: string, mime: string): string {
	if (isSvgPath(path)) return "image/svg+xml";
	const byName = /\.(png|gif|webp|bmp|avif|apng)$/i.exec(path)?.[1]?.toLowerCase();
	if (byName) return `image/${byName === "apng" ? "png" : byName}`;
	if (/\.jpe?g$/i.test(path)) return "image/jpeg";
	if (/\.ico$/i.test(path)) return "image/x-icon";
	return /^image\/[a-z0-9.+-]+$/i.test(mime) && mime !== "image/svg+xml" ? mime : "image/png";
}

export type LoadedFile = {
	name: string;
	blob: Blob;
	kind: ViewKind;
	/** Where the file is in the PC's workspace, when it came from there. */
	line?: number;
	/** The viewer only shows the start of a text file this long. */
	size: number;
};

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
const sessionRoute = (sessionId: string) => `/api/v1/sessions/${encodeURIComponent(sessionId)}`;
export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1) || path;

/** True for paths that must never be asked of the PC. */
function unsafePath(path: string): boolean {
	return !path.trim() || path.includes("\0") || path.split("/").includes("..");
}

async function fromArtifacts(api: Api, sessionId: string, path: string, maxBytes: number): Promise<LoadedFile> {
	const { blob, type } = await api.getBlob(`${sessionRoute(sessionId)}/artifact-files/${encodePath(path)}`, undefined, maxBytes);
	const kind = viewKindFor(path, type);
	return { name: baseName(path), blob: kind === "image" || kind === "svg" ? blob.slice(0, blob.size, imageTypeFor(path, type)) : blob, kind, size: blob.size };
}

async function fromWorkspace(api: Api, sessionId: string, path: string, line: number | undefined, maxBytes: number): Promise<LoadedFile> {
	const kind = viewKindFor(path);
	if (kind === "image") {
		const { blob, type } = await api.getBlob(`${sessionRoute(sessionId)}/workspace/file/blob`, { path, side: "after" }, maxBytes);
		return { name: baseName(path), blob: blob.slice(0, blob.size, imageTypeFor(path, type)), kind, line, size: blob.size };
	}
	const detail = await api.get<WorkspaceFileResponse>(`${sessionRoute(sessionId)}/workspace/file`, { path });
	// The workspace only hands out text and pictures: another file shows its name and size.
	if (detail.binary) return { name: baseName(path), blob: new Blob([], { type: "application/octet-stream" }), kind: "unknown", line, size: detail.size };
	const text = detail.content ?? "";
	const known = kind === "unknown" ? "text" : kind;
	return { name: baseName(path), blob: new Blob([text], { type: "text/plain;charset=utf-8" }), kind: known, line, size: detail.size || text.length };
}

/**
 * Fetches a file for the viewer. A workspace reference that the workspace does
 * not know is tried as an artifact of the same session, since a chat names both
 * the same way. Failures are `ApiError`s: use `describeFileError` to show them.
 */
export async function loadFile(api: Api, ref: FileRef, maxBytes = MAX_FILE_BYTES): Promise<LoadedFile> {
	if (unsafePath(ref.path)) throw new ApiError(404, "FILE_NOT_FOUND", "Bestand niet gevonden");
	if (ref.source === "artifact") return fromArtifacts(api, ref.sessionId, ref.path, maxBytes);
	try {
		return await fromWorkspace(api, ref.sessionId, ref.path, ref.line, maxBytes);
	} catch (failure) {
		if (!(failure instanceof ApiError) || failure.status !== 404 || ref.path.startsWith("/") || ref.path.startsWith("~")) throw failure;
		const found = await fromArtifacts(api, ref.sessionId, ref.path, maxBytes);
		return { ...found, line: ref.line };
	}
}

/** Plain words for a file that did not open: gone, too big, or the PC not reachable. */
export function describeFileError(error: unknown): string {
	if (error instanceof ApiError) {
		if (error.isOffline) return "Je pc is niet bereikbaar. Staat Ayo aan, en staat Verbinden met je telefoon aan?";
		if (error.status === 413 || error.code === "FILE_TOO_LARGE" || error.code === "WORKSPACE_FILE_TOO_LARGE") return "Dit bestand is te groot om op je telefoon te openen.";
		if (error.status === 404 || error.status === 410) return "Dit bestand is weg. Het is misschien verplaatst of verwijderd op je pc.";
		if (error.code === "UNSUPPORTED_WORKSPACE_BLOB") return "Je pc kan dit soort bestand niet naar je telefoon sturen.";
	}
	return describeError(error);
}

/** Keeps a blob URL for as long as the view shows it, then frees it. */
export function useBlobUrl(blob: Blob | undefined): string | undefined {
	const [url, setUrl] = useState<string>();
	useEffect(() => {
		if (!blob) {
			setUrl(undefined);
			return;
		}
		const created = URL.createObjectURL(blob);
		setUrl(created);
		return () => URL.revokeObjectURL(created);
	}, [blob]);
	return url;
}

/** What the sharing sheet or the download needs to name the file. */
function asFile(file: { name: string; blob: Blob }): File {
	return new File([file.blob], file.name, { type: file.blob.type || "application/octet-stream" });
}

/**
 * Open/Save: hands the file to the iOS share sheet (Save to Files, Open in…, AirDrop).
 * Where the browser cannot share files, the file downloads instead. Returns how it went.
 */
export async function shareFile(file: { name: string; blob: Blob }, env: { navigator?: Navigator; document?: Document } = {}): Promise<"shared" | "downloaded" | "cancelled"> {
	const nav = env.navigator ?? navigator;
	const doc = env.document ?? document;
	const payload = asFile(file);
	if (typeof nav.canShare === "function" && typeof nav.share === "function" && nav.canShare({ files: [payload] })) {
		try {
			await nav.share({ files: [payload], title: file.name });
			return "shared";
		} catch (failure) {
			if ((failure as { name?: string } | undefined)?.name === "AbortError") return "cancelled";
			// Sharing failed for another reason: fall through to the download.
		}
	}
	const url = URL.createObjectURL(payload);
	const link = doc.createElement("a");
	link.href = url;
	link.download = file.name;
	link.rel = "noopener";
	doc.body.append(link);
	link.click();
	link.remove();
	// Revoked a little later: some browsers start the download after the click returns.
	setTimeout(() => URL.revokeObjectURL(url), 10_000);
	return "downloaded";
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
