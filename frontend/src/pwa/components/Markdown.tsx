import { Children, isValidElement, memo, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { PluggableList } from "unified";
import { remarkPlainReferences, remarkSessionLinks } from "../../renderer/lib/session-links";
import type { FileRef } from "../lib/files";
import { classifyLink, joinFromDir, looksLikeFile, PC_ONLY_NOTE } from "../lib/links";
import { useLinkScope, useOpener, type LinkScope } from "../lib/open-context";
import { FileImage } from "./FileImage";

// Plain words that look like paths become code (and then open as files); no session ids are known here.
const NO_SESSIONS: ReadonlyMap<string, string> = new Map();
const PLUGINS = [remarkGfm, remarkSessionLinks, () => remarkPlainReferences(NO_SESSIONS)] as PluggableList;

/** Which file an image or link in the text means: a picture of `ao://…/artifacts/…`, or a path next to the text. */
function imageRef(src: string, scope: LinkScope): FileRef | undefined {
	const target = classifyLink(src, scope.lookup);
	if (target.kind === "artifact") return { source: "artifact", sessionId: target.sessionId, path: target.path };
	if (target.kind !== "none" && target.kind !== "file") return undefined;
	if (!scope.sessionId || /^[a-z][a-z\d+.-]*:/i.test(src) || src.startsWith("//") || src.startsWith("#")) return undefined;
	// An absolute path stays as written (the PC decides); a relative one starts at the text's own folder.
	const absolute = /^([/~]|[A-Za-z]:[\\/])/.test(src);
	const path = absolute ? (target.kind === "file" ? target.path : undefined) : joinFromDir(scope.baseDir, src.replace(/[?#].*$/, ""));
	if (!path) return undefined;
	return scope.source === "artifact" ? { source: "artifact", sessionId: scope.sessionId, path } : { source: "workspace", sessionId: scope.sessionId, path };
}

function Link({ href, children }: { href?: string; children?: ReactNode }) {
	const scope = useLinkScope();
	const opener = useOpener();
	const target = classifyLink(href, scope.lookup, scope.baseDir);
	switch (target.kind) {
		case "external":
			return (
				<a className="pwa-link" href={target.url} rel="noopener noreferrer nofollow" target="_blank">
					{children}
				</a>
			);
		case "session":
		case "artifact":
		case "file":
		case "pc-only":
		case "local-page":
			return (
				<button className="pwa-link" data-link={target.kind} onClick={() => opener.openLink(href ?? "", scope)} title={target.kind === "pc-only" ? PC_ONLY_NOTE : undefined} type="button">
					{children}
				</button>
			);
		default:
			// Not a link the phone may follow: its text stays, the address goes.
			return <span>{children}</span>;
	}
}

function Img({ src, alt }: { src?: string | Blob; alt?: string }) {
	const scope = useLinkScope();
	const opener = useOpener();
	const address = typeof src === "string" ? src : "";
	const ref = address ? imageRef(address, scope) : undefined;
	if (!ref) {
		// A picture from the web is not loaded: the app only shows what its own PC sends.
		const web = classifyLink(address);
		return web.kind === "external" ? (
			<a className="pwa-link" href={web.url} rel="noopener noreferrer nofollow" target="_blank">
				{alt || "Picture"}
			</a>
		) : (
			<span className="pwa-inline-note">{alt || "Picture"}</span>
		);
	}
	return <FileImage alt={alt ?? ""} file={ref} onOpenFile={() => opener.openFile(ref)} />;
}

function Code({ className, children }: { className?: string; children?: ReactNode }) {
	const scope = useLinkScope();
	const opener = useOpener();
	const text = Children.toArray(children).join("");
	const block = Boolean(className) || text.includes("\n");
	if (block) return <code className={className}>{children}</code>;
	const known = scope.lookup?.(text);
	const target = known || looksLikeFile(text) ? classifyLink(text, scope.lookup, scope.baseDir) : undefined;
	if (target?.kind === "file") {
		return (
			<button className="pwa-link pwa-link-code" data-link="file" onClick={() => opener.openLink(text, scope)} type="button">
				<code>{children}</code>
			</button>
		);
	}
	return <code>{children}</code>;
}

const COMPONENTS: Components = {
	a: ({ href, children }) => <Link href={href}>{children}</Link>,
	// A paragraph that is only a link becomes a row of its own, easy to hit with a thumb. The row is the link
	// itself, so a tap beside it still does nothing.
	p: ({ node, children }) => {
		const parts = (node?.children ?? []).filter((child) => !(child.type === "text" && child.value.trim() === ""));
		const bare = parts.length === 1 && parts[0]?.type === "element" && parts[0].tagName === "a";
		return <p className={bare ? "pwa-link-row" : undefined}>{children}</p>;
	},
	img: ({ src, alt }) => <Img alt={alt} src={src} />,
	code: ({ className, children }) => <Code className={className}>{children}</Code>,
	pre: ({ children }) => {
		// A block of code scrolls sideways instead of widening the chat.
		const only = Children.toArray(children)[0];
		return <pre className="pwa-pre">{isValidElement(only) ? only : children}</pre>;
	},
	table: ({ children }) => (
		<div className="pwa-table-scroll" role="region" tabIndex={0} aria-label="Table">
			<table>{children}</table>
		</div>
	),
};

/**
 * A message as formatted text. Raw HTML in the text is never an element (the
 * parser shows it as plain text), and links and pictures go through
 * `classifyLink`, so only the links the phone may follow are clickable.
 */
function MarkdownText({ text }: { text: string }) {
	return (
		<div className="pwa-md">
			<ReactMarkdown components={COMPONENTS} remarkPlugins={PLUGINS} urlTransform={(url) => url}>
				{text}
			</ReactMarkdown>
		</div>
	);
}

export default memo(MarkdownText);
