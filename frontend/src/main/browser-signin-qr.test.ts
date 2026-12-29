import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
	bestReading,
	decodeQrPixels,
	encodeGreyPng,
	isQrImage,
	parseQrScan,
	QR_REFRESH_SCRIPT,
	QR_SCAN_SCRIPT,
	readQr,
	type QrDecodeCache,
} from "./browser-signin-qr";
import { codeCandidate as candidate } from "./browser-signin-qr-fixtures";

const png = (url: string) => Buffer.from(url.slice("data:image/png;base64,".length), "base64");

describe("reading a code the page shows", () => {
	it("finds a real code and makes a picture of it that is a code again", () => {
		const reading = readQr(candidate("https://example.test/link?t=made-up-token"));
		expect(reading).not.toBeNull();
		expect(isQrImage(reading!.image)).toBe(true);
		// The picture we show is itself a readable code that says the same thing.
		const bytes = png(reading!.image);
		expect(bytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
		const width = bytes.readUInt32BE(16);
		const height = bytes.readUInt32BE(20);
		expect(width).toBe(height);
		expect(width).toBeGreaterThanOrEqual(272);
		const idat = bytes.subarray(bytes.indexOf("IDAT") + 4, bytes.indexOf("IEND") - 4);
		const raw = inflateSync(idat);
		const pixels = new Uint8Array(width * height);
		for (let y = 0; y < height; y += 1) pixels.set(raw.subarray(y * (width + 1) + 1, (y + 1) * (width + 1)), y * width);
		const again = decodeQrPixels(pixels, width, height);
		expect(again?.hash).toBe(reading!.hash);
	});

	it("gives a new fingerprint for a new code, and the same one for the same code", () => {
		const a = readQr(candidate("code-one"))!;
		const b = readQr(candidate("code-two"))!;
		expect(a.hash).not.toBe(b.hash);
		expect(readQr(candidate("code-one"))!.hash).toBe(a.hash);
	});

	it("keeps the text of the code out of everything it returns", () => {
		const reading = readQr(candidate("made-up-secret-session-token"))!;
		expect(JSON.stringify(reading)).not.toContain("made-up-secret-session-token");
		expect(Buffer.from(reading.image.slice(22), "base64").toString("latin1")).not.toContain("made-up-secret-session-token");
	});

	it("adds the quiet zone when the page draws the code edge to edge, and enlarges a small one", () => {
		const reading = readQr(candidate("edge-to-edge", {}, { quiet: 0, scale: 3 }));
		expect(reading).not.toBeNull();
		const bytes = png(reading!.image);
		const width = bytes.readUInt32BE(16);
		expect(width).toBeGreaterThanOrEqual(272);
		const raw = inflateSync(bytes.subarray(bytes.indexOf("IDAT") + 4, bytes.indexOf("IEND") - 4));
		// The first row of the picture is the quiet zone: all white.
		expect(Array.from(raw.subarray(1, width + 1)).every((value) => value === 255)).toBe(true);
	});

	it("reads a code with a logo in the middle", () => {
		expect(readQr(candidate("with-a-logo-in-the-middle", {}, { logo: true, version: 5 }))).not.toBeNull();
	});

	it("shows an inverted (light on dark) code as black on white", () => {
		const reading = readQr(candidate("dark-theme-code", {}, { invert: true }));
		expect(reading).not.toBeNull();
		const bytes = png(reading!.image);
		const width = bytes.readUInt32BE(16);
		const raw = inflateSync(bytes.subarray(bytes.indexOf("IDAT") + 4, bytes.indexOf("IEND") - 4));
		const pixels = new Uint8Array(width * width);
		for (let y = 0; y < width; y += 1) pixels.set(raw.subarray(y * (width + 1) + 1, (y + 1) * (width + 1)), y * width);
		expect(pixels[0]).toBe(255);
		expect(decodeQrPixels(pixels, width, width)).not.toBeNull();
	});

	it("says nothing is a code for a plain picture or a blank one", () => {
		const noise = new Uint8Array(200 * 200).map((_, i) => (i * 7919) % 251);
		expect(readQr({ kind: "img", w: 200, h: 200, luma: noise, covered: false, faded: false, refresh: false })).toBeNull();
		expect(readQr({ kind: "img", w: 100, h: 100, luma: new Uint8Array(10_000).fill(255), covered: false, faded: false, refresh: false })).toBeNull();
	});

	it("marks a covered, blurred or faded code as expired and passes on the page's own button", () => {
		expect(readQr(candidate("covered", { covered: true, refresh: true }))).toMatchObject({ expired: true, refresh: true });
		expect(readQr(candidate("blurred", { faded: true }))).toMatchObject({ expired: true, refresh: false });
		expect(readQr(candidate("fine"))).toMatchObject({ expired: false });
	});

	it("prefers the page's current code over an expired one", () => {
		const scan = { candidates: [candidate("old-code", { covered: true }), candidate("fresh-code")] };
		expect(bestReading(scan)?.expired).toBe(false);
		expect(bestReading({ candidates: [candidate("old-code", { covered: true })] })?.expired).toBe(true);
		expect(bestReading({ candidates: [] })).toBeNull();
	});

	it("decodes new pictures only a few times in a window, so an animated page cannot keep the process busy", () => {
		let allowed = 3;
		const budget = { allow: () => allowed-- > 0, refusals: 0 };
		const cache: QrDecodeCache = new Map();
		const results = Array.from({ length: 6 }, (_, i) => readQr(candidate(`animated-${i}`), cache, budget));
		expect(results.filter(Boolean)).toHaveLength(3);
		expect(budget.refusals).toBe(3);
		// What was skipped is not cached as "no code": it is looked at again when the budget allows.
		expect(cache.size).toBe(3);
		allowed = 1;
		expect(readQr(candidate("animated-5"), cache, budget)).not.toBeNull();
		// A picture seen before costs nothing.
		allowed = 0;
		expect(readQr(candidate("animated-0"), cache, budget)).not.toBeNull();
	});

	it("does not decode the same picture twice", () => {
		const cache: QrDecodeCache = new Map();
		const first = readQr(candidate("cached"), cache)!;
		expect(cache.size).toBe(1);
		expect(readQr(candidate("cached"), cache)!.image).toBe(first.image);
		for (let i = 0; i < 12; i += 1) readQr(candidate(`code-${i}`), cache);
		expect(cache.size).toBeLessThanOrEqual(8);
	});
});

describe("what a page answers", () => {
	const answer = (candidates: unknown[], token?: unknown) => JSON.stringify({ candidates, token });
	const item = (w: number, h: number, bytes: number, extra: Record<string, unknown> = {}) => ({
		kind: "canvas", w, h, luma: Buffer.alloc(bytes, 7).toString("base64"), covered: false, faded: false, refresh: false, ...extra,
	});

	it("accepts a well-formed answer", () => {
		const scan = parseQrScan(answer([item(40, 40, 1600, { covered: true })], "48"));
		expect(scan?.candidates).toHaveLength(1);
		expect(scan?.candidates[0]).toMatchObject({ w: 40, h: 40, covered: true });
		expect(scan?.token).toBe("48");
	});

	it("drops what does not fit: wrong sizes, wrong kinds, too many, a bad token", () => {
		expect(parseQrScan(answer([item(40, 40, 10)]))?.candidates).toHaveLength(0);
		expect(parseQrScan(answer([item(2000, 2000, 4)]))?.candidates).toHaveLength(0);
		expect(parseQrScan(answer([{ ...item(40, 40, 1600), kind: "iframe" }]))?.candidates).toHaveLength(0);
		expect(parseQrScan(answer(Array.from({ length: 9 }, () => item(40, 40, 1600))))?.candidates).toHaveLength(6);
		expect(parseQrScan(answer([], "<script>alert(1)</script>"))?.token).toBeUndefined();
		expect(parseQrScan(answer([], "AB12-CD34"))?.token).toBe("AB12-CD34");
		expect(parseQrScan("not json")).toBeNull();
		expect(parseQrScan(42)).toBeNull();
		expect(parseQrScan(JSON.stringify({ candidates: "x" }))).toBeNull();
	});

	it("only lets a small PNG data URL through to the card", () => {
		expect(isQrImage(`data:image/png;base64,${Buffer.from("abc").toString("base64")}`)).toBe(true);
		for (const bad of ["https://evil.test/x.png", "data:text/html;base64,AAAA", "data:image/png;base64,AA AA", "javascript:alert(1)", 5, undefined]) {
			expect(isQrImage(bad)).toBe(false);
		}
		expect(isQrImage(`data:image/png;base64,${"A".repeat(2_000_000)}`)).toBe(false);
	});
});

describe("the page scripts", () => {
	it("are valid scripts", () => {
		for (const script of [QR_SCAN_SCRIPT, QR_REFRESH_SCRIPT]) expect(() => new Function(`return ${script}`)).not.toThrow();
	});

	it("never read a form field and never reach for the network", () => {
		for (const script of [QR_SCAN_SCRIPT, QR_REFRESH_SCRIPT]) {
			expect(script).not.toMatch(/\.value\b/);
			expect(script).not.toMatch(/fetch\(|XMLHttpRequest|sendBeacon|WebSocket|localStorage|document\.cookie/);
		}
	});
});

describe("the png writer", () => {
	it("writes a valid grey png", () => {
		const bytes = encodeGreyPng(new Uint8Array([0, 255, 255, 0]), 2, 2);
		expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
		expect(bytes.readUInt32BE(16)).toBe(2);
		expect(inflateSync(bytes.subarray(bytes.indexOf("IDAT") + 4, bytes.indexOf("IEND") - 4))).toEqual(Buffer.from([0, 0, 255, 0, 255, 0]));
	});
});
