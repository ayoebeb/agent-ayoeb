import { PlainError } from "./api";
import { newId } from "./uuid";
import { dataUrlToBase64, prepareImage, readAsDataUrl } from "./images";
import { formatBytes } from "./files";
import type { Outgoing } from "./queries";

/** The biggest file the phone sends in one message. The PC takes 50 MB, but a phone connection should not be asked for that. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** A photo or a file waiting in the message box. */
export type Picked = Outgoing & { id: string; name: string; previewUrl?: string; size: number };

/** Why a file did not go in the box, in plain words. */
export class TooBigError extends PlainError {
	constructor(name: string, size: number) {
		super(`${name} is te groot om vanaf je telefoon te sturen (${formatBytes(size)}). Het maximum is ${formatBytes(MAX_UPLOAD_BYTES)}.`);
		this.name = "TooBigError";
	}
}

/** Photos are shrunk (reusing the photo code of the Stand reply); every other file goes as it is. */
export async function pickFile(file: File): Promise<Picked> {
	const id = newId();
	if (/^image\/(png|jpe?g|gif|webp|bmp)$/i.test(file.type)) {
		const image = await prepareImage(file);
		const size = Math.ceil((image.data.length * 3) / 4);
		if (size > MAX_UPLOAD_BYTES) throw new TooBigError(image.name, size);
		return { kind: "image", id, name: image.name, previewUrl: image.previewUrl, size, image: { mimeType: image.mimeType, data: image.data } };
	}
	if (file.size > MAX_UPLOAD_BYTES) throw new TooBigError(file.name || "Dit bestand", file.size);
	const data = dataUrlToBase64(await readAsDataUrl(file));
	return { kind: "file", id, name: file.name || "bestand", size: file.size, file: { mimeType: file.type || "application/octet-stream", data } };
}
