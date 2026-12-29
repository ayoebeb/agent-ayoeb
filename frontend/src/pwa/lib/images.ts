import { PlainError, type AttachmentInput } from "./api";

/** A photo ready to send: what the daemon takes, and a small picture to show. */
export type PreparedImage = AttachmentInput & { name: string; previewUrl: string };

/** "data:image/png;base64,AAAA" becomes "AAAA". */
export function dataUrlToBase64(dataUrl: string): string {
	const comma = dataUrl.indexOf(",");
	return comma < 0 ? dataUrl : dataUrl.slice(comma + 1);
}

export function readAsDataUrl(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result ?? ""));
		reader.onerror = () => reject(new PlainError("De foto kon niet worden gelezen"));
		reader.readAsDataURL(blob);
	});
}

/**
 * Shrinks a photo so it uploads quickly over a phone connection: a camera
 * picture is several megabytes, a screenshot-sized one is enough to read.
 * Where the browser cannot resize, the original file is sent as it is.
 */
export async function prepareImage(file: File, maxEdge = 1600): Promise<PreparedImage> {
	let blob: Blob = file;
	let mimeType = file.type || "image/jpeg";
	if (typeof createImageBitmap === "function" && typeof document !== "undefined") {
		try {
			const bitmap = await createImageBitmap(file);
			const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
			const canvas = document.createElement("canvas");
			canvas.width = Math.max(1, Math.round(bitmap.width * scale));
			canvas.height = Math.max(1, Math.round(bitmap.height * scale));
			const context = canvas.getContext("2d");
			if (context && scale < 1) {
				context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
				const resized = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
				if (resized) {
					blob = resized;
					mimeType = "image/jpeg";
				}
			}
			bitmap.close?.();
		} catch {
			// Keep the original file.
		}
	}
	const dataUrl = await readAsDataUrl(blob);
	return { mimeType, data: dataUrlToBase64(dataUrl), name: file.name || "foto", previewUrl: dataUrl };
}
