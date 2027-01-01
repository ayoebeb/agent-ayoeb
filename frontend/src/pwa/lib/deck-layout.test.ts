import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COMMIT_FRACTION, TILT } from "./deck";

// jsdom tekent niets, dus de plek van de labels en de kleuren van de kaarten worden hier gerekend uit wat pwa.css zegt.

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "pwa.css"), "utf8");
const block = (selector: string): string => {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const found = new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`).exec(css);
	if (!found) throw new Error(`geen regel voor ${selector}`);
	return found[1]!;
};
const px = (rule: string, property: string): number => {
	const found = new RegExp(`(?:^|[\\s;])${property}:\\s*(-?[\\d.]+)px`).exec(rule);
	if (!found) throw new Error(`geen ${property} in ${rule}`);
	return Number(found[1]);
};

const pad = px(block(".pwa-dk").replace("padding:", "padding-top:").replace(/padding-top:\s*\S+\s+(\d+)px[^;]*/, "padding-left: $1px"), "padding-left");

describe("de labels van een veeg blijven in beeld", () => {
	const tag = block(".pwa-dk-tag");
	const rightTag = block('.pwa-dk-tag[data-side="right"]');
	const leftTag = block('.pwa-dk-tag[data-side="left"]');
	const maxWidthFraction = Number(/max-width:\s*([\d.]+)%/.exec(tag)![1]) / 100;

	it("zet het label van rechts vegen links op de kaart en dat van links vegen rechts, onderin en rechtop", () => {
		expect(rightTag).toMatch(/\bleft:\s*16px/);
		expect(rightTag).not.toMatch(/\bright:/);
		expect(leftTag).toMatch(/\bright:\s*16px/);
		expect(leftTag).not.toMatch(/\bleft:/);
		// Onderin, dus vrij van het project en de titel bovenin.
		expect(tag).toMatch(/\bbottom:\s*18px/);
		expect(tag).not.toMatch(/\btop:/);
	});

	it.each([375, 430])("heeft op de afstand waarop de veeg telt het hele label binnen een scherm van %ipx, ook met een lange keuze", (viewport) => {
		const cardWidth = viewport - 2 * pad;
		const distance = COMMIT_FRACTION * cardWidth;
		const cardHeight = 520;
		// Een lange naam vult het label tot zijn maximale breedte.
		const tagWidth = maxWidthFraction * cardWidth;
		const tagHeight = 76;
		for (const side of ["right", "left"] as const) {
			const sign = side === "right" ? 1 : -1;
			const angle = ((TILT * distance) / cardWidth) * sign * (Math.PI / 180);
			// Het label in de kaart: rechts vegen = links op de kaart, links vegen = rechts.
			const localX = side === "right" ? px(rightTag, "left") + tagWidth / 2 - cardWidth / 2 : cardWidth / 2 - px(leftTag, "right") - tagWidth / 2;
			const localY = cardHeight / 2 - px(tag, "bottom") - tagHeight / 2;
			// De kaart kantelt om zijn midden; het label draait terug en blijft rechtop, alleen zijn midden verhuist mee.
			const centreX = pad + cardWidth / 2 + sign * distance + (localX * Math.cos(angle) - localY * Math.sin(angle));
			expect(centreX - tagWidth / 2, `${side} links`).toBeGreaterThanOrEqual(0);
			expect(centreX + tagWidth / 2, `${side} rechts`).toBeLessThanOrEqual(viewport);
		}
	});
});

describe("de kaarten achter elkaar schijnen niet door elkaar heen", () => {
	it("maakt elke kaart ondoorzichtig: diepte komt van schaal, stand en een dimlaag, niet van doorzichtigheid", () => {
		for (const selector of ['.pwa-dk-slot', '.pwa-dk-slot[data-i="1"]', '.pwa-dk-slot[data-i="2"]', '.pwa-dk-slot[data-flying]']) expect(block(selector), selector).not.toMatch(/\bopacity:/);
		expect(block(".pwa-dk-card")).toMatch(/background:\s*var\(--gr\)/);
		expect(block('.pwa-dk-slot[data-i="1"]')).toMatch(/scale\(0\.95\)/);
		expect(block('.pwa-dk-slot[data-i="2"]')).toMatch(/scale\(0\.9\)/);
	});

	it("dimt de kaarten achterin met de kleur van de achtergrond, steeds meer, in donker en licht", () => {
		expect(block(".pwa-dk-card::after")).toMatch(/background:\s*var\(--bg\)/);
		const one = Number(/opacity:\s*([\d.]+)/.exec(block('.pwa-dk-slot[data-i="1"] .pwa-dk-card::after'))![1]);
		const two = Number(/opacity:\s*([\d.]+)/.exec(block('.pwa-dk-slot[data-i="2"] .pwa-dk-card::after'))![1]);
		expect(one).toBeGreaterThan(0);
		expect(two).toBeGreaterThan(one);
		// De kaart (--gr) en de achtergrond (--bg) verschillen in beide thema's, dus de dimlaag maakt echt een ander oppervlak.
		const themes = [...css.matchAll(/--bg:\s*(#[0-9a-f]{3,6});[\s\S]*?--gr:\s*(#[0-9a-f]{3,6});/gi)];
		expect(themes.length).toBeGreaterThanOrEqual(2);
		for (const [, bg, gr] of themes) expect(bg!.toLowerCase()).not.toBe(gr!.toLowerCase());
	});
});
