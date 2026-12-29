// Writes the iPhone start screens (src/pwa/public/splash/*.png): one plain graphite
// picture per screen size, the colour of the app's own background, so opening the
// app from the Home Screen never flashes white. Run by hand when a new iPhone size
// comes out: `node scripts/make-phone-splash.mjs`. The same list is in index.html.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

export const GRAPHITE = [0x1b, 0x1c, 0x1d];

/** Portrait screens: [width, height] in points and the pixel ratio. */
export const SCREENS = [
	[320, 568, 2],
	[375, 667, 2],
	[414, 736, 3],
	[375, 812, 3],
	[414, 896, 2],
	[414, 896, 3],
	[390, 844, 3],
	[428, 926, 3],
	[393, 852, 3],
	[430, 932, 3],
	[402, 874, 3],
	[440, 956, 3],
];

export const splashName = (width, height, ratio) => `splash-${width * ratio}x${height * ratio}.png`;

const crcTable = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});
function crc32(buffer) {
	let c = 0xffffffff;
	for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, "ascii");
	data.copy(out, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
	return out;
}

export function solidPng(width, height, [r, g, b]) {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2, 0, 0, 0], 8); // 8 bit, truecolour, no interlace
	const row = Buffer.alloc(1 + width * 3);
	for (let x = 0; x < width; x++) row.set([r, g, b], 1 + x * 3);
	const raw = Buffer.concat(Array.from({ length: height }, () => row));
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const out = join(dirname(fileURLToPath(import.meta.url)), "../src/pwa/public/splash");
	mkdirSync(out, { recursive: true });
	for (const [width, height, ratio] of SCREENS) {
		writeFileSync(join(out, splashName(width, height, ratio)), solidPng(width * ratio, height * ratio, GRAPHITE));
	}
	console.log(`wrote ${SCREENS.length} start screens to ${out}`);
}
