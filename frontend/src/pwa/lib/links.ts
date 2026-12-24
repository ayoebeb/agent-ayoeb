import { isHostLocalWebLink } from "../../renderer/lib/loopback";
import { parseArtifactLink, parseSessionLink } from "../../renderer/lib/session-links";
import { explicitWorkspaceFilePath, normalizeWorkspaceFileReference, workspaceFileReferenceLine } from "../../renderer/lib/workspace-file-path";

/** What tapping a link does in the phone app. Anything not listed here is not clickable. */
export type LinkTarget =
	/** http/https: opens outside the app. */
	| { kind: "external"; url: string }
	/** An address of the PC itself that cannot be shared (https, another 127.x address, `*.localhost`): it cannot open on a phone. */
	| { kind: "pc-only"; url: string }
	/** A page of the PC's own `localhost:<port>` (http): the PC shares that port over Tailscale and the phone opens `path` there. */
	| { kind: "local-page"; port: number; path: string }
	/** `ao://sessions/{project}/{session}`: that chat, in the app. */
	| { kind: "session"; projectId: string; sessionId: string }
	/** `ao://sessions/{project}/{session}/artifacts/{path}`: that file, in the viewer. */
	| { kind: "artifact"; projectId: string; sessionId: string; path: string }
	/** A file of the open chat's workspace, at a line when one is given. */
	| { kind: "file"; path: string; line?: number }
	/** `#heading` in the same message: nothing to open. */
	| { kind: "anchor"; id: string }
	| { kind: "none" };

const NONE: LinkTarget = { kind: "none" };
const SCHEME = /^([a-z][a-z\d+.-]*):/i;

/**
 * Decides what a link in a chat, a Stand card or a Stand link may do. It is the
 * one gate: a link only ever becomes a target listed above, so a scheme such as
 * `javascript:`, `data:`, `file:` or `blob:` is never clickable.
 *
 * `known` is the workspace file list of the chat the link sits in. It lets a
 * bare name like `README.md` open, and is only needed for those. `baseDir` is
 * the folder of the Markdown file the link is in: a relative path starts there.
 */
export function classifyLink(href: string | undefined, known?: (reference: string) => string | undefined, baseDir?: string): LinkTarget {
	const value = (href ?? "").trim();
	if (!value || /[\u0000-\u001f\u007f]/.test(value)) return NONE;
	if (value.startsWith("#")) return value.length > 1 ? { kind: "anchor", id: value.slice(1) } : NONE;
	// `//host/path` would take the page's own scheme.
	if (value.startsWith("//") || value.startsWith("\\\\")) return NONE;

	const scheme = SCHEME.exec(value)?.[1]?.toLowerCase();
	// A one-letter "scheme" is a Windows drive (`C:\work\a.ts`), not a scheme.
	if (scheme && scheme.length > 1) {
		if (scheme === "ao") {
			const artifact = parseArtifactLink(value);
			if (artifact) return { kind: "artifact", projectId: artifact.projectId, sessionId: artifact.sessionId, path: artifact.path };
			const session = parseSessionLink(value);
			return session ? { kind: "session", projectId: session.projectId, sessionId: session.sessionId } : NONE;
		}
		if (scheme !== "http" && scheme !== "https") return NONE;
		let url: URL;
		try {
			url = new URL(value);
		} catch {
			return NONE;
		}
		if (url.username || url.password) return NONE;
		if (!isHostLocalWebLink(value)) return { kind: "external", url: url.toString() };
		const port = sharablePort(url);
		return port ? { kind: "local-page", port, path: url.pathname + url.search + url.hash } : { kind: "pc-only", url: url.toString() };
	}

	// What is left names a file. `..` is never followed out of the workspace.
	const reference = scheme ? value.replace(/\\/g, "/") : value;
	if (baseDir !== undefined && isRelativeReference(reference)) {
		const joined = joinFromDir(baseDir, reference.replace(/[?#].*$/, "").replace(/:\d+(?::\d+)?$/, ""));
		const inFolder = joined && /\.[A-Za-z0-9]{1,8}$/.test(joined) ? joined : undefined;
		if (inFolder) {
			const line = workspaceFileReferenceLine(reference);
			return line === undefined ? { kind: "file", path: inFolder } : { kind: "file", path: inFolder, line };
		}
	}
	const path = known?.(reference) ?? explicitWorkspaceFilePath(reference);
	if (!path) return NONE;
	const normalized = normalizeWorkspaceFileReference(path);
	if (!normalized || normalized.split("/").includes("..")) return NONE;
	const line = workspaceFileReferenceLine(reference);
	return line === undefined ? { kind: "file", path: normalized } : { kind: "file", path: normalized, line };
}

/**
 * The port of a plain http link to this PC's own `localhost`, `127.0.0.1`,
 * `[::1]` or `0.0.0.0`, which the PC can share. Not https (the PC speaks plain
 * http to the page), not `app.localhost` (its name matters to the app) and not
 * another 127.x.x.x address.
 */
function sharablePort(url: URL): number | undefined {
	if (url.protocol !== "http:") return undefined;
	const host = url.hostname.replace(/\.$/, "").replace(/^\[(.*)\]$/, "$1");
	if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "0.0.0.0") return undefined;
	const port = url.port ? Number(url.port) : 80;
	return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

/** The short, plain note for a link that cannot open on the phone. */
export const PC_ONLY_NOTE = "This address runs on your PC only. Open it there.";

/** True when a tap on the link does something (the reason to draw it as a link). */
export function isClickable(target: LinkTarget): boolean {
	return target.kind !== "none" && target.kind !== "anchor";
}

const isRelativeReference = (reference: string) => !/^([/~\\]|[A-Za-z]:[\\/])/.test(reference);

/**
 * `relative` seen from the folder `baseDir`, as a path from the workspace root.
 * A path that climbs out of the root has no answer.
 */
export function joinFromDir(baseDir: string | undefined, relative: string): string | undefined {
	let decoded = relative;
	try {
		decoded = decodeURIComponent(relative);
	} catch {
		// A broken escape stays as written; the PC refuses a name it does not have.
	}
	const parts: string[] = [];
	for (const part of `${baseDir ?? ""}/${decoded}`.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (parts.length === 0) return undefined;
			parts.pop();
		} else parts.push(part);
	}
	return parts.length ? parts.join("/") : undefined;
}

/** Inline code that names a file, such as `src/app.ts:12`: worth a tap. Plain words and commands are not. */
export function looksLikeFile(text: string): boolean {
	return !/\s/.test(text) && /^[~./\\]?[\w@.+\-/\\:]*\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?)?$/.test(text);
}
