// Finding and checking the QR code a login page shows. Pure functions and page
// scripts, no Electron.
//
// How it works, and why:
//  - The picture is read inside the page's own frame (a canvas, an img or an inline
//    svg) and drawn on a canvas there. That needs no painting, so it works while the
//    Browser panel is hidden or closed. A screenshot of the view does not: Chromium
//    gives a view that was never shown, or that is detached, no surface and the
//    screenshot never returns.
//  - Only the top page and frames of the same exact origin are read (the caller picks
//    the frames). The page's own code is the only thing shown; the decoder (jsQR)
//    only finds the code, checks that it is a real QR code and tells when the page
//    replaced it. What the code says is hashed to notice a new code and then dropped.
//  - The picture, the grey pixels and the hash only ever go to Ayo's own window. They
//    are never sent to an agent, the daemon, a log or a file.
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import jsQR from "jsqr";

/** The largest side, in pixels, of a picture read from a page. */
const MAX_SIDE = 320;
/** Pictures sent to the main process. */
const MAX_CANDIDATES = 6;
/** Square pictures the page script looks at, largest first, to find those that look like a code. */
const MAX_LOOKED_AT = 12;
/** A card picture is shown at about this many CSS pixels; a smaller code is enlarged by a whole factor. */
const TARGET_SIDE = 272;
/** Quiet zone around a code, in modules. A scanner needs four. */
const QUIET_MODULES = 4;
const MAX_IMAGE_CHARS = 1_500_000;

/** A short code the page shows while it waits for the phone, such as "48" or "AB12-CD34". */
export const PAGE_CODE_PATTERN = /^(?:\d{2,8}|[A-Z0-9]{4}-[A-Z0-9]{4})$/;

// Shared by the scan and the refresh press, so both find the same code and the same button.
const PRELUDE = `
  const REFRESH_WORDS = /reload|refresh|new code|renew|expired|try again|generate|vernieuw|opnieuw|nieuwe code|aktualisier|neu laden|erneut|neuer code|actualiz|nuevo c|recharg|nouveau code|r[ée]essayer|atualiz|novo c|aggiorna|nuovo c|обнов|заново|нов[а-я]+ код|更新|刷新|重新|再読み込み|새로|다시/i;
  const visibleSize = (el) => {
    const r = el.getBoundingClientRect();
    return r.width >= 90 && r.height >= 90 && r.width <= 900 && r.height <= 900 && Math.abs(r.width / r.height - 1) <= 0.25;
  };
  const shown = (el) => {
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkVisibilityCSS: true });
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden';
  };
  const findCandidates = () => {
    const out = [];
    for (const el of document.querySelectorAll('canvas, img, svg')) {
      if (el.tagName.toLowerCase() === 'svg' && el.parentElement && el.parentElement.closest('svg')) continue;
      if (!shown(el) || !visibleSize(el)) continue;
      const r = el.getBoundingClientRect();
      out.push({ el, area: r.width * r.height });
    }
    out.sort((a, b) => b.area - a.area);
    return out.slice(0, ${MAX_LOOKED_AT}).map((item) => item.el);
  };
  // Covered by something else (an "expired" layer), blurred or faded: the code is not the page's current one.
  const state = (el) => {
    const r = el.getBoundingClientRect();
    let covering = null;
    let covered = 0;
    let inside = 0;
    for (const [fx, fy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
      const x = r.left + r.width * fx;
      const y = r.top + r.height * fy;
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
      inside += 1;
      const hit = document.elementFromPoint(x, y);
      if (hit && hit !== el && !el.contains(hit)) {
        covered += 1;
        covering = covering || hit;
      }
    }
    let faded = false;
    let opacity = 1;
    let node = el;
    for (let i = 0; i < 6 && node && node.nodeType === 1; i += 1, node = node.parentElement) {
      const s = getComputedStyle(node);
      opacity *= parseFloat(s.opacity || '1');
      const blur = /blur\\(([\\d.]+)px/.exec(s.filter || '');
      if (blur && parseFloat(blur[1]) >= 1) faded = true;
    }
    if (opacity < 0.7) faded = true;
    return { covering, isCovered: inside > 0 && covered >= 2, faded };
  };
  const refreshControl = (el, covering) => {
    const usable = (c) => c && c.isConnected && !c.closest('form') && c.getBoundingClientRect().width > 0
      && (c.tagName !== 'A' || !c.getAttribute('href') || c.getAttribute('href') === '#' || (() => { try { return new URL(c.href, location.href).origin === location.origin && !/^javascript:/i.test(c.getAttribute('href')); } catch (e) { return false; } })());
    const pick = (root) => {
      if (!root) return null;
      const list = [];
      if (root.closest) { const self = root.closest('button, [role="button"], a'); if (self) list.push(self); }
      if (root.querySelectorAll) list.push(...root.querySelectorAll('button, [role="button"], a'));
      return list.find((c) => usable(c)) || null;
    };
    // Over the code: the layer's own button. Otherwise a nearby button that talks about a new code.
    const own = pick(covering);
    if (own) return own;
    let container = el.parentElement;
    for (let i = 0; i < 3 && container; i += 1, container = container.parentElement) {
      for (const c of container.querySelectorAll('button, [role="button"], a')) {
        const label = (c.getAttribute('aria-label') || c.textContent || '').trim();
        if (label.length < 80 && REFRESH_WORDS.test(label) && usable(c)) return c;
      }
    }
    return null;
  };
`;

/**
 * Looks at one frame: every square canvas, img and inline svg that could be a QR
 * code, as grey pixels (one byte each) read in the page, and whether the page
 * covers, blurs or fades it. Also a short code the page shows while it waits for
 * the phone. Never reads a form field.
 */
export const QR_SCAN_SCRIPT = `(async () => {
  ${PRELUDE}
  const b64 = (bytes) => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const draw = (source, nw, nh) => {
    const scale = Math.min(1, ${MAX_SIDE} / Math.max(nw, nh));
    const w = Math.max(1, Math.round(nw * scale));
    const h = Math.max(1, Math.round(nh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(source, 0, 0, w, h);
    const rgba = ctx.getImageData(0, 0, w, h).data;
    const luma = new Uint8Array(w * h);
    for (let i = 0, j = 0; j < luma.length; i += 4, j += 1) luma[j] = (rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000;
    // Two clusters, dark and light, around the picture's own mean: a code in any colour is, a photo or a
    // gradient is not. This only decides the order (code-like pictures first), nothing is dropped for it.
    let sum = 0;
    for (let i = 0; i < luma.length; i += 1) sum += luma[i];
    const mean = sum / luma.length;
    let darkSum = 0, darkN = 0, lightSum = 0, lightN = 0;
    for (let i = 0; i < luma.length; i += 1) {
      if (luma[i] < mean) { darkSum += luma[i]; darkN += 1; } else { lightSum += luma[i]; lightN += 1; }
    }
    let codeLike = false;
    if (darkN > 0 && lightN > 0) {
      const darkMean = darkSum / darkN, lightMean = lightSum / lightN;
      let near = 0;
      for (let i = 0; i < luma.length; i += 1) {
        if (Math.abs(luma[i] - (luma[i] < mean ? darkMean : lightMean)) <= 45) near += 1;
      }
      codeLike = lightMean - darkMean >= 60 && near / luma.length >= 0.8 && darkN / luma.length >= 0.1 && darkN / luma.length <= 0.8;
    }
    return { w, h, luma: b64(luma), codeLike };
  };
  const svgToImage = async (el, side) => {
    if (el.querySelectorAll('*').length > 6000) return null;
    const clone = el.cloneNode(true);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    const box = el.getBoundingClientRect();
    if (!clone.getAttribute('viewBox')) clone.setAttribute('viewBox', '0 0 ' + box.width + ' ' + box.height);
    clone.setAttribute('width', String(side));
    clone.setAttribute('height', String(side));
    const original = el.querySelectorAll('*');
    const copies = clone.querySelectorAll('*');
    original.forEach((node, i) => {
      const style = getComputedStyle(node);
      const copy = copies[i];
      if (!copy || !copy.style) return;
      copy.style.fill = style.fill;
      copy.style.stroke = style.stroke;
      copy.style.opacity = style.opacity;
      copy.style.display = style.display;
    });
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml' }));
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      return image;
    } finally {
      URL.revokeObjectURL(url);
    }
  };
  const candidates = [];
  for (const el of findCandidates()) {
    try {
      const tag = el.tagName.toLowerCase();
      const box = el.getBoundingClientRect();
      let picture = null;
      if (tag === 'canvas') picture = draw(el, el.width, el.height);
      else if (tag === 'img') {
        if (el.complete && el.naturalWidth > 0) picture = draw(el, el.naturalWidth, el.naturalHeight);
      } else {
        const side = Math.min(${MAX_SIDE}, Math.max(200, Math.round(box.width)));
        const image = await svgToImage(el, side);
        if (image) picture = draw(image, side, side);
      }
      if (!picture) continue;
      const s = state(el);
      candidates.push({ kind: tag, w: picture.w, h: picture.h, luma: picture.luma, covered: s.isCovered, faded: s.faded, refresh: Boolean(refreshControl(el, s.covering)), codeLike: picture.codeLike });
    } catch (error) {
      // A picture of another origin (the canvas is tainted) or one that does not decode: not read.
    }
  }
  // Code-like pictures first (largest first within each group), and no more than the main process looks at.
  candidates.sort((a, b) => Number(b.codeLike) - Number(a.codeLike));
  candidates.length = Math.min(candidates.length, ${MAX_CANDIDATES});
  for (const item of candidates) delete item.codeLike;
  let token = null;
  if (candidates.length === 0) {
    for (const el of document.querySelectorAll('div, span, p, strong, b, h1, h2, h3, code')) {
      if (el.childElementCount > 8) continue;
      const text = (el.textContent || '').trim();
      if (text.length < 2 || text.length > 9 || !/^(?:\\d{2,8}|[A-Z0-9]{4}-[A-Z0-9]{4})$/.test(text)) continue;
      if (parseFloat(getComputedStyle(el).fontSize) < 22 || !shown(el)) continue;
      token = text;
      break;
    }
  }
  return JSON.stringify({ candidates, token });
})()`;

/**
 * Presses the page's own button for a new code, the one found over the expired
 * code or next to it. Answers "pressed" or "none". Never presses anything in a
 * form, and no link that leaves the page's origin.
 */
export const QR_REFRESH_SCRIPT = `(() => {
  ${PRELUDE}
  for (const el of findCandidates()) {
    const s = state(el);
    if (!s.isCovered && !s.faded) continue;
    const control = refreshControl(el, s.covering);
    if (control) {
      control.click();
      return 'pressed';
    }
  }
  return 'none';
})()`;

export type QrCandidate = {
	kind: "canvas" | "img" | "svg";
	w: number;
	h: number;
	/** One grey byte per pixel, row by row. */
	luma: Uint8Array;
	/** Something is drawn over the code. */
	covered: boolean;
	/** The code is blurred or faded. */
	faded: boolean;
	/** The page has its own button for a new code. */
	refresh: boolean;
};

export type QrScan = { candidates: QrCandidate[]; token?: string };

function fromBase64(value: string, expected: number): Uint8Array | null {
	if (typeof value !== "string" || value.length > MAX_SIDE * MAX_SIDE * 2) return null;
	const bytes = Buffer.from(value, "base64");
	return bytes.length === expected ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length) : null;
}

/** Narrows what a page script answered. Anything unexpected is dropped, never guessed at. */
export function parseQrScan(raw: unknown): QrScan | null {
	if (typeof raw !== "string") return null;
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!value || typeof value !== "object") return null;
	const list = (value as { candidates?: unknown }).candidates;
	if (!Array.isArray(list)) return null;
	const candidates: QrCandidate[] = [];
	for (const item of list.slice(0, MAX_CANDIDATES)) {
		if (!item || typeof item !== "object") continue;
		const entry = item as Record<string, unknown>;
		const w = Number(entry.w);
		const h = Number(entry.h);
		const kind = entry.kind === "canvas" || entry.kind === "img" || entry.kind === "svg" ? entry.kind : null;
		if (!kind || !Number.isInteger(w) || !Number.isInteger(h) || w < 21 || h < 21 || w > MAX_SIDE || h > MAX_SIDE) continue;
		const luma = fromBase64(entry.luma as string, w * h);
		if (!luma) continue;
		candidates.push({ kind, w, h, luma, covered: entry.covered === true, faded: entry.faded === true, refresh: entry.refresh === true });
	}
	const token = (value as { token?: unknown }).token;
	return { candidates, ...(typeof token === "string" && PAGE_CODE_PATTERN.test(token) ? { token } : {}) };
}

export type QrDecoded = {
	/** A short fingerprint of what the code says. Changes when the page shows a new code. */
	hash: string;
	/** The code, cropped with a white quiet zone, as a PNG data URL. */
	image: string;
};

export type QrReading = QrDecoded & {
	/** The page covers, blurs or fades it: it is not the page's current code. */
	expired: boolean;
	/** The page has its own button for a new code. */
	refresh: boolean;
};

/** Pictures that were already decoded (or found to be no code), so a page that repaints the same picture costs nothing. Memory only. */
export type QrDecodeCache = Map<string, QrDecoded | null>;

/**
 * Checks that a picture is a real QR code and makes the picture to show: the
 * page's own pixels, cropped to the code, black on white, with a quiet zone, and
 * enlarged by a whole factor so it stays sharp. The text of the code is hashed and
 * dropped. Null when no code is found.
 */
export function decodeQrPixels(luma: Uint8Array, w: number, h: number): QrDecoded | null {
	const rgba = new Uint8ClampedArray(w * h * 4);
	for (let i = 0; i < luma.length; i += 1) {
		const v = luma[i] ?? 255;
		rgba[i * 4] = v;
		rgba[i * 4 + 1] = v;
		rgba[i * 4 + 2] = v;
		rgba[i * 4 + 3] = 255;
	}
	let inverted = false;
	let found = jsQR(rgba, w, h, { inversionAttempts: "dontInvert" });
	if (!found) {
		// jsQR's own "onlyInvert" mode fails on some pictures (it throws), so the grey values are turned over here.
		for (let i = 0; i < rgba.length; i += 4) {
			const v = 255 - (rgba[i] ?? 0);
			rgba[i] = v;
			rgba[i + 1] = v;
			rgba[i + 2] = v;
		}
		found = jsQR(rgba, w, h, { inversionAttempts: "dontInvert" });
		inverted = found !== null;
	}
	if (!found) return null;

	const corners = [found.location.topLeftCorner, found.location.topRightCorner, found.location.bottomRightCorner, found.location.bottomLeftCorner];
	const minX = Math.min(...corners.map((p) => p.x));
	const maxX = Math.max(...corners.map((p) => p.x));
	const minY = Math.min(...corners.map((p) => p.y));
	const maxY = Math.max(...corners.map((p) => p.y));
	const modules = 17 + 4 * Math.max(1, found.version);
	const module = Math.max(1, Math.max(maxX - minX, maxY - minY) / modules);
	const margin = Math.ceil(module * (QUIET_MODULES + 1));
	const side = Math.ceil(Math.max(maxX - minX, maxY - minY)) + 2 * margin;
	const x0 = Math.floor((minX + maxX) / 2 - side / 2);
	const y0 = Math.floor((minY + maxY) / 2 - side / 2);
	const factor = side >= TARGET_SIDE ? 1 : Math.ceil(TARGET_SIDE / side);
	const size = side * factor;
	// Whatever lies outside the page's own picture is white: that is the quiet zone.
	const out = new Uint8Array(size * size).fill(255);
	for (let y = 0; y < side; y += 1) {
		const sy = y0 + y;
		if (sy < 0 || sy >= h) continue;
		for (let x = 0; x < side; x += 1) {
			const sx = x0 + x;
			if (sx < 0 || sx >= w) continue;
			let v = luma[sy * w + sx] ?? 255;
			if (inverted) v = 255 - v;
			for (let dy = 0; dy < factor; dy += 1) {
				const row = (y * factor + dy) * size + x * factor;
				for (let dx = 0; dx < factor; dx += 1) out[row + dx] = v;
			}
		}
	}
	const image = `data:image/png;base64,${encodeGreyPng(out, size, size).toString("base64")}`;
	if (image.length > MAX_IMAGE_CHARS) return null;
	const text = found.binaryData && found.binaryData.length > 0 ? Buffer.from(found.binaryData) : Buffer.from(found.data, "utf8");
	return { hash: createHash("sha256").update(text).digest("hex").slice(0, 16), image };
}

export type DecodeBudget = { allow(): boolean; /** How often a decode was refused: the page is not "without a code" then, it was not looked at. */ refusals: number };

export function readQr(candidate: QrCandidate, cache?: QrDecodeCache, budget?: DecodeBudget): QrReading | null {
	const key = cache ? `${candidate.w}x${candidate.h}:${createHash("sha1").update(candidate.luma).digest("hex")}` : "";
	let decoded: QrDecoded | null | undefined = cache?.get(key);
	if (decoded === undefined) {
		// A page that redraws all the time must not keep this process busy: new pictures are decoded a few times a second at most.
		if (budget && !budget.allow()) {
			budget.refusals += 1;
			return null;
		}
		decoded = decodeQrPixels(candidate.luma, candidate.w, candidate.h);
		if (cache) {
			// A page that rotates its code for ten minutes would otherwise fill the cache.
			if (cache.size >= 8) cache.delete(cache.keys().next().value as string);
			cache.set(key, decoded);
		}
	}
	return decoded ? { ...decoded, expired: candidate.covered || candidate.faded, refresh: candidate.refresh } : null;
}

/** The best code of a scan: the first that reads, current ones before expired ones. */
export function bestReading(scan: QrScan, cache?: QrDecodeCache, budget?: DecodeBudget): QrReading | null {
	let expired: QrReading | null = null;
	for (const candidate of scan.candidates) {
		const reading = readQr(candidate, cache, budget);
		if (!reading) continue;
		if (!reading.expired) return reading;
		expired = expired ?? reading;
	}
	return expired;
}

// -- a small PNG writer: 8-bit grey, no dependencies ---------------------------------

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(bytes: Uint8Array): number {
	let c = 0xffffffff;
	for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Uint8Array): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(body.length);
	const typed = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(body)]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(typed));
	return Buffer.concat([length, typed, crc]);
}

/** An 8-bit grey PNG. `pixels` holds one byte per pixel, row by row. */
export function encodeGreyPng(pixels: Uint8Array, width: number, height: number): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8; // bit depth
	header[9] = 0; // grey
	const raw = Buffer.alloc((width + 1) * height);
	for (let y = 0; y < height; y += 1) {
		raw[y * (width + 1)] = 0; // filter: none
		raw.set(pixels.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", new Uint8Array(0)),
	]);
}

/** The picture the renderer may show: a PNG data URL of reasonable size, nothing else. */
export function isQrImage(value: unknown): value is string {
	return typeof value === "string" && value.length <= MAX_IMAGE_CHARS && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}
