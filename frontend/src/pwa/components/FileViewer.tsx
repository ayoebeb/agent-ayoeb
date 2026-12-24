import { Icon } from "./Icon";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useBackToClose } from "../lib/back";
import { usePanel } from "../lib/panel";
import { baseName, describeFileError, formatBytes, MAX_MARKDOWN_CHARS, MAX_TEXT_CHARS, shareFile, useBlobUrl, type FileRef, type LoadedFile } from "../lib/files";
import { LinkScopeContext } from "../lib/open-context";
import { useLoadedFile, useWorkspaceLookup } from "../lib/use-file";
import { MessageText } from "./MessageText";
import { ZoomImage } from "./ZoomImage";

// pdf.js is large: it is its own file and only comes when a PDF opens.
const PdfPages = lazy(() => import("./PdfPages"));

/**
 * One file, full screen: pictures, PDFs (every page), text, code and Markdown
 * open in the app; whatever the type, Open / Save sends it to the iOS share sheet.
 */
export function FileViewer({ file, title, onClose }: { file: FileRef; title?: string; onClose: () => void }) {
	const panel = usePanel({ kind: "push", onClose });
	useBackToClose(true, panel.closeFromHistory);
	const loaded = useLoadedFile(file);
	const data = loaded.data;
	const name = data?.name ?? title ?? baseName(file.path);
	const [note, setNote] = useState<string>();

	async function save() {
		if (!data) return;
		setNote(undefined);
		const result = await shareFile({ name: data.name, blob: data.blob });
		if (result === "downloaded") setNote("Saved to your downloads.");
	}

	return (
		<div aria-label={name} aria-modal="true" className="pwa-overlay pwa-viewer pwa-push" ref={panel.panelRef as RefObject<HTMLDivElement>} role="dialog">
			<header className="pwa-nav">
				<button className="pwa-back" onClick={panel.close} type="button">
					<Icon name="back" size={28} />
					Back
				</button>
				<div className="pwa-nav-mid">
					<span className="pwa-nav-title">{name}</span>
				</div>
				<span />
			</header>
			{note ? <p className="pwa-viewer-note" role="status">{note}</p> : null}
			<div className="pwa-viewer-body">
				{loaded.isPending ? <p className="pwa-muted pwa-pad">Opening…</p> : null}
				{loaded.isError ? <p className="pwa-error" role="alert">{describeFileError(loaded.error)}</p> : null}
				{data ? <Body data={data} file={file} /> : null}
			</div>
			<div className="pwa-dock pwa-viewer-dock">
				<button className="pwa-button pwa-button-primary pwa-button-big" disabled={!data || data.blob.size === 0} onClick={() => void save()} type="button">
					<Icon name="share" size={22} />
					Open / Save
				</button>
			</div>
		</div>
	);
}

function Body({ data, file }: { data: LoadedFile; file: FileRef }) {
	switch (data.kind) {
		case "image":
		case "svg":
			return <ImageBody data={data} />;
		case "pdf":
			return <PdfBody data={data} />;
		case "markdown":
		case "html":
		case "code":
		case "text":
			return <TextBody data={data} file={file} />;
		default:
			return <UnknownBody data={data} />;
	}
}

function ImageBody({ data }: { data: LoadedFile }) {
	// Drawn through <img> only: an SVG used this way runs no script and loads nothing.
	const url = useBlobUrl(data.blob);
	return url ? (
		<div className="pwa-viewer-image">
			<ZoomImage alt={data.name} src={url} />
		</div>
	) : null;
}

function PdfBody({ data }: { data: LoadedFile }) {
	const [failure, setFailure] = useState<string>();
	if (failure) return <p className="pwa-error" role="alert">{failure}</p>;
	return (
		<Suspense fallback={<p className="pwa-muted pwa-pad">Opening PDF…</p>}>
			<PdfPages blob={data.blob} onError={setFailure} />
		</Suspense>
	);
}

function UnknownBody({ data }: { data: LoadedFile }) {
	const empty = data.blob.size === 0;
	return (
		<div className="pwa-unknown">
			<p className="pwa-detail-title">{data.name}</p>
			<p className="pwa-muted">{formatBytes(data.size)}</p>
			<p>
				{empty
					? "The phone cannot show this file, and the PC does not send this kind of file from a workspace. Open it on your PC."
					: "The phone cannot show this kind of file here. Use Open / Save to open it in another app."}
			</p>
		</div>
	);
}

function TextBody({ data, file }: { data: LoadedFile; file: FileRef }) {
	const [text, setText] = useState<string>();
	const [cut, setCut] = useState(false);
	const [asSource, setAsSource] = useState(false);
	const [page, setPage] = useState(false);

	useEffect(() => {
		let gone = false;
		// A UTF-8 character is at most 4 bytes, so this much is enough for the shown part.
		void data.blob.slice(0, MAX_TEXT_CHARS * 4).text().then((whole) => {
			if (gone) return;
			setCut(whole.length > MAX_TEXT_CHARS || data.blob.size > MAX_TEXT_CHARS * 4);
			setText(whole.slice(0, MAX_TEXT_CHARS));
		});
		return () => {
			gone = true;
		};
	}, [data.blob]);

	if (text === undefined) return <p className="pwa-muted pwa-pad">Opening…</p>;
	const cutNote = cut ? <p className="pwa-viewer-note">Only the start is shown. Open / Save sends the whole file.</p> : null;

	if (data.kind === "markdown" && !asSource && text.length <= MAX_MARKDOWN_CHARS && !cut) {
		return (
			<div className="pwa-doc">
				<button className="pwa-button pwa-button-quiet pwa-doc-toggle" onClick={() => setAsSource(true)} type="button">
					Show source
				</button>
				<MarkdownDoc file={file} text={text} />
			</div>
		);
	}
	if (data.kind === "html" && page) {
		return (
			<div className="pwa-doc">
				<button className="pwa-button pwa-button-quiet pwa-doc-toggle" onClick={() => setPage(false)} type="button">
					Show text
				</button>
				{/* No scripts, no same-origin: the page cannot reach the app, the password or the PC. */}
				<iframe className="pwa-html-frame" referrerPolicy="no-referrer" sandbox="" srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">${text}`} title={data.name} />
			</div>
		);
	}
	return (
		<div className="pwa-doc">
			{data.kind === "html" ? (
				<button className="pwa-button pwa-button-quiet pwa-doc-toggle" onClick={() => setPage(true)} type="button">
					Show page
				</button>
			) : null}
			{data.kind === "markdown" ? (
				<button className="pwa-button pwa-button-quiet pwa-doc-toggle" onClick={() => setAsSource(false)} type="button">
					Show formatted
				</button>
			) : null}
			{cutNote}
			<CodeLines line={data.line} text={text} />
		</div>
	);
}

function MarkdownDoc({ file, text }: { file: FileRef; text: string }) {
	const lookup = useWorkspaceLookup(file.source === "workspace" ? file.sessionId : undefined);
	const scope = useMemo(
		() => ({ sessionId: file.sessionId, source: file.source, lookup, baseDir: file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "" }),
		[file, lookup],
	);
	return (
		<LinkScopeContext.Provider value={scope}>
			<MessageText text={text} />
		</LinkScopeContext.Provider>
	);
}

/** Text with a number on each line. A line the chat pointed at is marked and scrolled to. */
function CodeLines({ text, line }: { text: string; line?: number }) {
	const lines = useMemo(() => text.split("\n"), [text]);
	const marked = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		marked.current?.scrollIntoView?.({ block: "center" });
	}, [lines, line]);
	return (
		<pre className="pwa-code" tabIndex={0}>
			{lines.map((content, index) => (
				<span className="pwa-code-line" data-marked={line === index + 1 ? "true" : undefined} data-n={index + 1} key={index} ref={line === index + 1 ? marked : undefined}>
					{content || " "}
					{"\n"}
				</span>
			))}
		</pre>
	);
}
