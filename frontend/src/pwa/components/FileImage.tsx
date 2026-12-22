import { useState } from "react";
import { ApiError } from "../lib/api";
import { describeFileError, MAX_INLINE_IMAGE_BYTES, useBlobUrl, type FileRef } from "../lib/files";
import { useBackToClose } from "../lib/back";
import { useLoadedFile } from "../lib/use-file";
import { ZoomImage } from "./ZoomImage";

/**
 * A picture of a chat, shown in place from the PC. Big pictures are not pulled
 * into the chat (they open from the tap); tapping opens it full screen.
 */
export function FileImage({ file, alt, onOpenFile }: { file: FileRef; alt: string; onOpenFile?: () => void }) {
	const loaded = useLoadedFile(file, MAX_INLINE_IMAGE_BYTES);
	const url = useBlobUrl(loaded.data && (loaded.data.kind === "image" || loaded.data.kind === "svg") ? loaded.data.blob : undefined);
	const [open, setOpen] = useState(false);

	if (loaded.isError) {
		// Too big for the chat: it still opens on its own, where the limit is higher.
		const big = loaded.error instanceof ApiError && loaded.error.status === 413;
		return (
			<button className="pwa-inline-note" onClick={onOpenFile} type="button">
				{alt || "Picture"}: {big ? "big picture, tap to open" : describeFileError(loaded.error)}
			</button>
		);
	}
	if (!url) return <span className="pwa-inline-note">{loaded.isPending ? "Loading picture…" : alt || "Picture"}</span>;
	return (
		<>
			<button aria-label={`Open ${alt || "picture"} full screen`} className="pwa-inline-image" onClick={() => setOpen(true)} type="button">
				<img alt={alt} src={url} />
			</button>
			{open ? <Lightbox alt={alt} onClose={() => setOpen(false)} src={url} /> : null}
		</>
	);
}

/** A picture over everything, on black, for pinching in. */
export function Lightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
	useBackToClose(true, onClose);
	return (
		<div aria-label={alt || "Picture"} aria-modal="true" className="pwa-lightbox" role="dialog">
			<button className="pwa-lightbox-close" onClick={onClose} type="button">
				Close
			</button>
			<ZoomImage alt={alt} src={src} />
		</div>
	);
}
