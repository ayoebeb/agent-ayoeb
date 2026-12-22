import { memo, useLayoutEffect, useRef } from "react";
import { encodeQr, modulesForVersion } from "../../lib/qr-matrix";
import { paintQr, quietZonePx } from "./qr-paint";

/**
 * A QR code drawn on one canvas, synchronously.
 *
 * Encoding and drawing take a few milliseconds, so the code is on screen in
 * the same frame as the component: nothing loads, nothing is cached, and
 * there is no empty state to cover. (The earlier SVG renderer built a clip
 * path of more than a thousand elements per code and drew it after an async
 * image load, which is what made the settings page stutter.)
 *
 * `value` null clears the canvas. `onReady` runs right after a draw, also
 * where no canvas is available (tests), so callers need no special case.
 */
export const QrCanvas = memo(function QrCanvas({
	value,
	size,
	version,
	cache = false,
	className,
	onReady,
	"data-qr-value": dataQrValue,
}: {
	value: string | null;
	/** Side of the square, in CSS px. */
	size: number;
	/** Pin the QR version. Omitted, the encoder picks the smallest version
	 *  and the quiet zone follows it. */
	version?: number;
	/** The code is public (a store link, the decoy): keep its encoding for next
	 *  time. Off by default, because a pairing code carries the password. */
	cache?: boolean;
	className?: string;
	onReady?: () => void;
	"data-qr-value"?: string;
}) {
	const ref = useRef<HTMLCanvasElement>(null);
	// Read through a ref so a new callback identity does not redraw the code.
	const onReadyRef = useRef(onReady);
	onReadyRef.current = onReady;

	// Layout effect, so the code is in the first painted frame.
	useLayoutEffect(() => {
		const canvas = ref.current;
		if (!canvas) return undefined;
		const draw = () => {
			const ctx = canvas.getContext("2d");
			if (!ctx) return;
			const dpr = Math.max(1, window.devicePixelRatio || 1);
			const pixels = Math.round(size * dpr);
			// Resizing the backing store clears it; either way the draw below covers it.
			// Check both sides: a new canvas is 300×150, so where `pixels` is 300
			// (240 px at 125% scaling) the width already matches and a width-only
			// check would leave the code drawn into half its height.
			if (canvas.width !== pixels || canvas.height !== pixels) {
				canvas.width = pixels;
				canvas.height = pixels;
			}
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			if (value === null) {
				ctx.clearRect(0, 0, size, size);
				return;
			}
			const matrix = encodeQr(value, { version, cache });
			// The quiet zone follows the pinned version, so a longer payload that
			// needs a bigger one keeps the same outer box.
			const margin = quietZonePx(size, modulesForVersion(version ?? matrix.version));
			paintQr(ctx, matrix, { size, margin, showLogo: false, logo: null });
		};
		try {
			draw();
		} catch {
			// The code is purely visual: where it cannot be drawn, fail silent
			// rather than crash the settings page.
		}
		if (value !== null) onReadyRef.current?.();
		return undefined;
	}, [value, size, version, cache]);

	return (
		<canvas
			ref={ref}
			aria-hidden="true"
			className={className}
			data-qr-value={dataQrValue}
			style={{ width: size, height: size }}
		/>
	);
});
