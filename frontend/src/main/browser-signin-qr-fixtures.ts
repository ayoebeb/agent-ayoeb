// Test helpers: real QR codes as the grey pixels a page script reads, and the
// answers of the page scripts. Not used by the app.
import { encodeQr } from "../renderer/lib/qr-matrix";
import type { QrCandidate } from "./browser-signin-qr";

export type CodeOptions = { scale?: number; quiet?: number; invert?: boolean; logo?: boolean; version?: number };

/** A code as grey pixels the way a page script reads them: dark modules, a quiet zone, `scale` pixels per module. */
export function codeLuma(value: string, options: CodeOptions = {}): { luma: Uint8Array; w: number; h: number } {
	const matrix = encodeQr(value, { version: options.version ?? 3 });
	const scale = options.scale ?? 6;
	const quiet = options.quiet ?? 4;
	const side = (matrix.modules + 2 * quiet) * scale;
	const luma = new Uint8Array(side * side).fill(255);
	for (let row = 0; row < matrix.modules; row += 1) {
		for (let col = 0; col < matrix.modules; col += 1) {
			if (!matrix.isDark(row, col)) continue;
			for (let y = 0; y < scale; y += 1) {
				for (let x = 0; x < scale; x += 1) luma[((row + quiet) * scale + y) * side + (col + quiet) * scale + x] = 0;
			}
		}
	}
	if (options.logo) {
		const from = Math.floor(side * 0.43);
		const to = Math.floor(side * 0.57);
		for (let y = from; y < to; y += 1) for (let x = from; x < to; x += 1) luma[y * side + x] = (x + y) % 2 ? 40 : 220;
	}
	if (options.invert) for (let i = 0; i < luma.length; i += 1) luma[i] = 255 - (luma[i] ?? 0);
	return { luma, w: side, h: side };
}

export function codeCandidate(value: string, extra: Partial<QrCandidate> = {}, options: CodeOptions = {}): QrCandidate {
	const { luma, w, h } = codeLuma(value, options);
	return { kind: "canvas", w, h, luma, covered: false, faded: false, refresh: false, ...extra };
}

/** What QR_SCAN_SCRIPT answers for these candidates. */
export function scanAnswer(candidates: QrCandidate[], token?: string): string {
	return JSON.stringify({
		candidates: candidates.map((candidate) => ({
			kind: candidate.kind,
			w: candidate.w,
			h: candidate.h,
			luma: Buffer.from(candidate.luma).toString("base64"),
			covered: candidate.covered,
			faded: candidate.faded,
			refresh: candidate.refresh,
		})),
		token: token ?? null,
	});
}
