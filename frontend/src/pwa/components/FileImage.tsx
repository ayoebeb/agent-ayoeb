import { useEffect, useState, type RefObject } from "react";
import { ApiError } from "../lib/api";
import { describeFileError, MAX_INLINE_IMAGE_BYTES, useBlobUrl, type FileRef } from "../lib/files";
import { useBackToClose } from "../lib/back";
import { usePanel } from "../lib/panel";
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
	const ratio = useImageRatio(url);

	if (loaded.isError) {
		// Too big for the chat: it still opens on its own, where the limit is higher.
		const big = loaded.error instanceof ApiError && loaded.error.status === 413;
		return (
			<button className="pwa-inline-note" onClick={onOpenFile} type="button">
				{alt || "Foto"}: {big ? "grote foto, tik om te openen" : describeFileError(loaded.error)}
			</button>
		);
	}
	// Tot de foto er is staat er al een vak op de plek, zodat de chat niet verspringt als hij binnenkomt.
	if (!url) return loaded.isPending ? <span aria-label="Foto laden" className="pwa-inline-image pwa-inline-wait" role="img" style={boxOf(DEFAULT_RATIO)} /> : <span className="pwa-inline-note">{alt || "Foto"}</span>;
	return (
		<>
			{/* De grootte van het vak staat vast vóór de foto is getekend: hij kan daarna niet meer groeien. Geen lazy: de foto is al binnen. */}
			<button aria-label={`Open ${alt || "foto"} op het hele scherm`} className="pwa-inline-image" onClick={() => setOpen(true)} style={boxOf(ratio ?? DEFAULT_RATIO)} type="button">
				<img alt={alt} decoding="async" src={url} />
			</button>
			{open ? <Lightbox alt={alt} onClose={() => setOpen(false)} src={url} /> : null}
		</>
	);
}

/** Breed ten opzichte van hoog als de foto nog niet bekend is: een liggende foto, zoals de camera maakt. */
const DEFAULT_RATIO = 4 / 3;
/** Zo hoog wordt een foto in een chat hoogstens. */
export const PHOTO_MAX_HEIGHT = 300;

/** Het vak van een foto: zijn verhouding en een vaste breedte, zodat zijn hoogte bekend is voor hij is getekend. */
export function boxOf(ratio: number): { aspectRatio: string; width: string } {
	return { aspectRatio: String(ratio), width: `min(${Math.round(PHOTO_MAX_HEIGHT * ratio)}px, 68vw)` };
}

/** De verhouding van een foto (breed gedeeld door hoog), zodra de telefoon hem kent. */
function useImageRatio(url: string | undefined): number | undefined {
	const [ratio, setRatio] = useState<number>();
	useEffect(() => {
		setRatio(undefined);
		if (!url || typeof Image === "undefined") return;
		let live = true;
		const probe = new Image();
		probe.onload = () => {
			if (live && probe.naturalWidth > 0 && probe.naturalHeight > 0) setRatio(probe.naturalWidth / probe.naturalHeight);
		};
		probe.src = url;
		return () => {
			live = false;
			probe.onload = null;
		};
	}, [url]);
	return ratio;
}

/** A picture over everything, on black, for pinching in. */
export function Lightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
	const panel = usePanel({ kind: "fade", onClose });
	useBackToClose(true, panel.closeFromHistory);
	return (
		<div aria-label={alt || "Foto"} aria-modal="true" className="pwa-lightbox" ref={panel.panelRef as RefObject<HTMLDivElement>} role="dialog">
			<button className="pwa-lightbox-close" onClick={panel.close} type="button">
				Sluiten
			</button>
			<ZoomImage alt={alt} src={src} />
		</div>
	);
}
