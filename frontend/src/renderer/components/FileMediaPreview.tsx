import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useHostConnection } from "../hooks/useHostConnection";
import { snapshotBlobUrl, type FilesSource } from "../hooks/useSessionWorkspaceFiles";
import { getApiBaseUrl } from "../lib/api-client";
import { artifactContentUrl } from "../lib/artifact-content-url";
import { useArtifactZoomTarget } from "../lib/artifact-zoom";
import { mediaCrossOrigin, type FileMediaKind } from "../lib/file-media";
import { PdfPreview } from "./PdfPreview";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";
import { ZoomableImage } from "./ZoomableImage";

export function FileMediaPreview({ hostId, kind, path, sessionId, source, version, side = "after" }: {
	side?: "before" | "after";
 hostId?: string;
	kind: FileMediaKind;
	path: string;
	sessionId: string;
	source: FilesSource;
	version: number | string;
}) {
	const { t } = useTranslation();
	const { baseUrl: remoteBaseUrl } = useHostConnection(hostId);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	// An image in the artifact viewer zooms; a PDF hooks the same zoom into its own scale.
	const imageZoom = useArtifactZoomTarget(kind === "image");
	const base = hostId ? remoteBaseUrl : getApiBaseUrl();
	// Use the streamed preview route: the image-diff blob route buffers whole
	// revisions and caps them at 16 MiB, which is too small for recordings.
	const rawUrl = source.kind === "snapshot" ? base === undefined ? undefined : snapshotBlobUrl(base,sessionId,path,source,side) : source.kind === "artifact" ? artifactContentUrl(sessionId, path, source.rawUrl, source.savedVersion) : base === undefined ? undefined
		: `${base}/api/v1/sessions/${encodeURIComponent(sessionId)}/preview/files/${path.split("/").map(encodeURIComponent).join("/")}?raw=true&v=${encodeURIComponent(version)}`;
	const src = source.kind === "artifact" && rawUrl ? `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}v=${encodeURIComponent(version)}` : rawUrl;
	if (!src || failedSrc === src) {
		const retry = () => {
			setFailedSrc(null);
		};
		return <PanelMessage action={src ? <RetryButton onClick={retry} /> : undefined}>{t("files.error.loadFile")}</PanelMessage>;
	}
	const onError = () => setFailedSrc(src);
	if (kind === "pdf") return <PdfPreview key={src} onError={onError} path={path} src={src} />;
	const crossOrigin = mediaCrossOrigin(src);
	return (
		<div className="grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] place-items-center overflow-hidden p-3">
			{kind === "image" && imageZoom.controller ? (
				<ZoomableImage controller={imageZoom.controller} crossOrigin={crossOrigin} alt={path} aria-label={path} key={src} onError={onError} src={src} />
			) : kind === "image" ? (
				<img crossOrigin={crossOrigin} alt={path} aria-label={path} className="size-full min-h-0 min-w-0 object-contain" key={src} onError={onError} src={src} />
			) : kind === "video" ? (
				<video crossOrigin={crossOrigin} aria-label={path} className="size-full min-h-0 min-w-0 object-contain" controls key={src} onError={onError} playsInline preload="metadata" src={src} />
			) : (
				<audio crossOrigin={crossOrigin} aria-label={path} className="w-full max-w-lg" controls key={src} onError={onError} preload="metadata" src={src} />
			)}
		</div>
	);
}
