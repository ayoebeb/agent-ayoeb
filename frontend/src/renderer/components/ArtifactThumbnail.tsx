import { useQuery } from "@tanstack/react-query";
import { artifactFileIcon } from "./artifact-file-icon";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isInlineArtifactUrl } from "../../shared/agent-page-url";
import { sessionArtifactFileQueryOptions } from "../hooks/useSessionWorkspaceFiles";
import { artifactContentUrl } from "../lib/artifact-content-url";
import { fileMediaKind, mediaCrossOrigin } from "../lib/file-media";
import type { ArtifactRow } from "../lib/artifacts";
import { isMermaidPath, isRasterImagePath, isSvgPath } from "../lib/image-files";
import { isDelimitedTextPath } from "../lib/delimited-text";
import { isMarkdownPreviewPath, stripMarkdownFrontmatter } from "../lib/markdown-frontmatter";
import { MermaidBlock } from "./chat/MermaidBlock";
import { cn } from "../lib/utils";
import { MarkdownFileView } from "./markdown/MarkdownFileView";
import { PdfPreview } from "./PdfPreview";
import { TableFileView } from "./TableFileView";

const PAGE_WIDTH = 1000;
const PAGE_HEIGHT = 625;
const MARKDOWN_PAGE_WIDTH = 700;

/** Gallery previews load near the viewport; pages keep the isolated inline origin. */
export function ArtifactThumbnail({ row, previewLive = true, pageHeight = PAGE_HEIGHT }: { row: ArtifactRow; previewLive?: boolean; /** Layout height of an HTML page, for tiles taller than 16:10. */ pageHeight?: number }) {
	const { t } = useTranslation();
	const container = useRef<HTMLSpanElement>(null);
	const [visible, setVisible] = useState(false);
	const [width, setWidth] = useState(0);
	const [failed, setFailed] = useState(false);
	const [pageAvailable, setPageAvailable] = useState<boolean>();
	const imagePath = isRasterImagePath(row.path) || isSvgPath(row.path);
	const plainText = /\.(?:txt|json|jsonl|yaml|yml|toml|ini|conf|log|xml|css|js|jsx|ts|tsx|sql|sh|py|go|rs|diff|patch)$/i.test(row.path);
	const table = isDelimitedTextPath(row.path);
	const mermaid = isMermaidPath(row.path);
	const isMarkdown = row.kind === "markdown" || isMarkdownPreviewPath(row.path);
	const textPreview = isMarkdown || plainText || table || mermaid;
	const pdfPath = /\.pdf$/i.test(row.path);
	const rawUrl = row.rawUrl;
	const contentUrl = artifactContentUrl(row.sessionId, row.path, rawUrl);
	const page = previewLive && row.kind === "html"
		? row.inlineUrl && isInlineArtifactUrl(row.inlineUrl) ? row.inlineUrl : undefined
		: undefined;
	const image = imagePath ? contentUrl : undefined;
	// A local video shows the frame Chromium paints after a metadata preload,
	// which reads only the ranges it needs rather than the whole file.
	const video = fileMediaKind(row.path) === "video" ? contentUrl : undefined;
	const pdf = previewLive && pdfPath ? contentUrl : undefined;
	const readText = visible && Boolean(contentUrl) && textPreview;
	const fileOptions = sessionArtifactFileQueryOptions(row.sessionId, row.path, rawUrl);
	const file = useQuery({
		...fileOptions,
		queryKey: [...fileOptions.queryKey, row.updatedAt],
		enabled: readText,
		staleTime: Infinity,
		gcTime: 10 * 60_000,
		retry: false,
	});
	useEffect(() => setFailed(false), [contentUrl, pdf]);
	useLayoutEffect(() => {
		const element = container.current;
		if (!element) return;
		const bounds = element.getBoundingClientRect();
		if (bounds.width > 0 && bounds.bottom >= -200 && bounds.top <= window.innerHeight + 200) {
			setVisible(true);
			return;
		}
		const observer = new IntersectionObserver(([entry]) => {
			if (!entry?.isIntersecting) return;
			setVisible(true);
			observer.disconnect();
		}, { rootMargin: "200px" });
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	useLayoutEffect(() => {
		setPageAvailable(undefined);
		if (!visible || !page || !contentUrl) return;
		const controller = new AbortController();
		// A cross-origin iframe fires load even for a 404 JSON response. Check
		// the readable artifact route before framing it, without retaining HTML.
		void fetch(contentUrl, { signal: controller.signal, cache: "no-store" })
			.then(async (response) => {
				await response.body?.cancel();
				if (!controller.signal.aborted) setPageAvailable(response.ok);
			})
			.catch(() => {
				if (!controller.signal.aborted) setPageAvailable(false);
			});
		return () => controller.abort();
	}, [visible, page, contentUrl, row.updatedAt]);
	useLayoutEffect(() => {
		const element = container.current;
		if (!element || (!page && !isMarkdown)) return;
		const initialWidth = element.getBoundingClientRect().width;
		if (initialWidth > 0) setWidth(initialWidth);
		const observer = new ResizeObserver(([entry]) => {
			if (entry && entry.contentRect.width > 0) setWidth(entry.contentRect.width);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [page, isMarkdown]);
	const content = file.data && !file.data.binary ? file.data.content : "";
	const preview = isMarkdown ? stripMarkdownFrontmatter(content) : content;
	const text = plainText && content.trim() ? content.slice(0, 4000) : "";
	const Icon = artifactFileIcon(row);
	const unavailable = failed || (readText && file.isError) || pageAvailable === false || (page && !contentUrl) || (textPreview && !contentUrl)
		|| (!page && !image && !video && !pdf && !textPreview)
		|| (file.isSuccess && textPreview && !preview.trim());
	const placeholder = (
		<span className="absolute inset-0 grid place-items-center text-passive" title={t("artifactLink.noPreview")}>
			<Icon className="size-7" />
		</span>
	);
	return (
		<span inert ref={container} className={cn("pointer-events-none absolute inset-0 block overflow-hidden", isMarkdown || plainText ? "ao-document-surface" : "bg-[var(--solid-muted,var(--muted))]")} aria-hidden="true">
			{unavailable ? placeholder : !visible ? null : image ? (
				<img src={image} alt="" loading="eager" onError={() => setFailed(true)} className="h-full w-full object-cover object-top" />
			) : video ? (
				<video crossOrigin={mediaCrossOrigin(video)} muted onError={() => setFailed(true)} playsInline preload="metadata" src={video} tabIndex={-1} className="h-full w-full object-cover object-top" />
			) : page ? (
				pageAvailable ? (
					<iframe
						src={page}
						title={row.name}
						sandbox="allow-scripts allow-same-origin"
						loading="eager"
						tabIndex={-1}
						className="absolute left-0 top-0 origin-top-left border-0 bg-[var(--solid-muted,var(--muted))]"
						style={{ width: PAGE_WIDTH, height: pageHeight, transform: `scale(${width / PAGE_WIDTH})` }}
					/>
				) : null
			) : pdf ? (
				<div className="flex h-full min-h-0 flex-col overflow-hidden">
					<PdfPreview firstPageOnly onError={() => setFailed(true)} path={row.path} src={`${pdf}${pdf.includes("?") ? "&" : "?"}v=${encodeURIComponent(row.updatedAt)}`} />
				</div>
			) : table ? (
				<TableFileView content={content.slice(0, 4000)} path={row.path} />
			) : mermaid ? (
				<div className="h-full overflow-hidden p-3"><MermaidBlock code={content} /></div>
			) : plainText ? (
				<pre className="m-0 h-full overflow-hidden whitespace-pre-wrap break-words p-4 font-mono text-caption leading-relaxed text-foreground [mask-image:linear-gradient(to_bottom,black_75%,transparent)]">{text}</pre>
			) : (
				<span
					className="absolute left-0 top-0 block origin-top-left"
					style={{ width: MARKDOWN_PAGE_WIDTH, height: PAGE_HEIGHT, transform: `scale(${width / MARKDOWN_PAGE_WIDTH})` }}
				>
					<MarkdownFileView
						artifactOrigin={contentUrl ? new URL(rawUrl ?? contentUrl).origin : undefined}
						content={content}
						filePath={row.path}
						presentation="thumbnail"
						sessionId={row.sessionId}
						truncated={file.data?.contentTruncated ?? false}
						version={file.dataUpdatedAt}
					/>
				</span>
			)}
		</span>
	);
}
