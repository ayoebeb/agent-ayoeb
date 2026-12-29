import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { MessageText } from "../components/MessageText";
import { Page } from "../components/Page";
import { ZoomImage } from "../components/ZoomImage";
import { baseName, describeFileError, formatBytes, MAX_MARKDOWN_CHARS, MAX_TEXT_CHARS, shareFile, useBlobUrl, type FileRef, type LoadedFile } from "../lib/files";
import { LinkScopeContext } from "../lib/open-context";
import { showToast } from "../lib/toast";
import { useLoadedFile, useWorkspaceLookup } from "../lib/use-file";

// pdf.js is groot: het is een eigen bestand en komt pas als er een pdf opent.
const PdfPages = lazy(() => import("../components/PdfPages"));

/**
 * Eén bestand, beeldvullend: foto's, pdf's (alle pagina's), tekst, code en Markdown openen in de app.
 * Wat het ook is, "Delen of bewaren" stuurt het naar het deelmenu van de iPhone.
 */
export function FilePage({ file, title }: { file: FileRef; title?: string }) {
	const loaded = useLoadedFile(file);
	const data = loaded.data;
	const name = data?.name ?? title ?? baseName(file.path);

	async function save() {
		if (!data) return;
		const result = await shareFile({ name: data.name, blob: data.blob });
		if (result === "downloaded") showToast("Bewaard in je downloads");
	}

	return (
		<Page label={name} scroll={false} title={name}>
			<div className="pwa-view">
				{loaded.isPending ? <p className="pwa-mu pwa-list-pad">Openen…</p> : null}
				{loaded.isError ? <p className="pwa-error" role="alert">{describeFileError(loaded.error)}</p> : null}
				{data ? <Body data={data} file={file} /> : null}
			</div>
			<div className="pwa-view-dock">
				<button className="pwa-bt" data-p disabled={!data || data.blob.size === 0} onClick={() => void save()} type="button">
					<Icon name="share" />
					Delen of bewaren
				</button>
			</div>
		</Page>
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
	// Alleen via <img>: een svg die zo getekend wordt voert niets uit en laadt niets.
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
		<Suspense fallback={<p className="pwa-mu pwa-list-pad">Pdf openen…</p>}>
			<PdfPages blob={data.blob} onError={setFailure} />
		</Suspense>
	);
}

function UnknownBody({ data }: { data: LoadedFile }) {
	const empty = data.blob.size === 0;
	return (
		<div className="pwa-doc">
			<p><b>{data.name}</b></p>
			<p className="pwa-mu">{formatBytes(data.size)}</p>
			<p>
				{empty
					? "Je telefoon kan dit bestand niet laten zien, en je pc stuurt dit soort bestand niet vanuit een werkmap. Open het op je pc."
					: "Je telefoon kan dit soort bestand hier niet laten zien. Kies Delen of bewaren om het in een andere app te openen."}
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
		// Een UTF-8-teken is hoogstens 4 bytes, dus dit is genoeg voor het getoonde deel.
		void data.blob.slice(0, MAX_TEXT_CHARS * 4).text().then((whole) => {
			if (gone) return;
			setCut(whole.length > MAX_TEXT_CHARS || data.blob.size > MAX_TEXT_CHARS * 4);
			setText(whole.slice(0, MAX_TEXT_CHARS));
		});
		return () => {
			gone = true;
		};
	}, [data.blob]);

	if (text === undefined) return <p className="pwa-mu pwa-list-pad">Openen…</p>;
	const toggle = (label: string, on: () => void) => (
		<div className="pwa-doc-bar">
			<button onClick={on} type="button">{label}</button>
		</div>
	);

	if (data.kind === "markdown" && !asSource && text.length <= MAX_MARKDOWN_CHARS && !cut) {
		return (
			<div className="pwa-doc">
				{toggle("Toon de bron", () => setAsSource(true))}
				<MarkdownDoc file={file} text={text} />
			</div>
		);
	}
	if (data.kind === "html" && page) {
		return (
			<div className="pwa-doc">
				{toggle("Toon de tekst", () => setPage(false))}
				{/* Geen scripts, niet dezelfde herkomst: de pagina kan de app, het wachtwoord en je pc niet bereiken. */}
				<iframe className="pwa-html-frame" referrerPolicy="no-referrer" sandbox="" srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">${text}`} title={data.name} />
			</div>
		);
	}
	return (
		<div className="pwa-doc">
			{data.kind === "html" ? toggle("Toon de pagina", () => setPage(true)) : null}
			{data.kind === "markdown" ? toggle("Toon opgemaakt", () => setAsSource(false)) : null}
			{cut ? <p className="pwa-small">Alleen het begin staat hier. Delen of bewaren stuurt het hele bestand.</p> : null}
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

/** Tekst met een nummer per regel. Een regel waar de chat naar wees is gemarkeerd en in beeld. */
function CodeLines({ text, line }: { text: string; line?: number }) {
	const lines = useMemo(() => text.split("\n"), [text]);
	const marked = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		marked.current?.scrollIntoView?.({ block: "center" });
	}, [lines, line]);
	return (
		<pre className="pwa-code" data-no-swipe tabIndex={0}>
			{lines.map((content, index) => (
				<span className="pwa-code-line" data-marked={line === index + 1 ? "true" : undefined} data-n={index + 1} key={index} ref={line === index + 1 ? marked : undefined}>
					{content || " "}
					{"\n"}
				</span>
			))}
		</pre>
	);
}
