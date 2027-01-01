import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "pwa.css"), "utf8");

function tokens(block: string): Record<string, string> {
	const full = (hex: string) => (hex.length === 4 ? `#${[...hex.slice(1)].map((c) => c + c).join("")}` : hex);
	return Object.fromEntries([...block.matchAll(/--([a-z0-9]+):\s*(#[0-9a-f]{6}|#[0-9a-f]{3})\b/gi)].map((match) => [match[1]!, full(match[2]!)]));
}

const luminance = (hex: string) => {
	const [r, g, b] = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const ratio = (a: string, b: string) => {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi! + 0.05) / (lo! + 0.05);
};

const dark = tokens(/:root \{([^}]*)\}/.exec(css)?.[1] ?? "");
const light = { ...dark, ...tokens(/prefers-color-scheme: light\) \{\s*:root \{([^}]*)\}/.exec(css)?.[1] ?? "") };

describe("de kleuren halen WCAG AA (4,5 : 1) in donker en licht", () => {
	for (const [name, theme] of [["donker", dark], ["licht", light]] as const) {
		it(name, () => {
			expect(Object.keys(theme).length).toBeGreaterThan(8);
			const pairs: [string, string][] = [["ink", "bg"], ["ink", "gr"], ["mu", "bg"], ["mu", "gr"], ["mu", "gr2"], ["ac", "bg"], ["ac", "gr"], ["aci", "acb"], ["ok", "gr"], ["wa", "gr"], ["wa", "bg"], ["re", "gr"], ["re", "bg"]];
			for (const [fg, bg] of pairs) expect(ratio(theme[fg]!, theme[bg]!), `${fg} op ${bg}`).toBeGreaterThanOrEqual(4.5);
			// Witte tekst op de berichten van jezelf.
			expect(ratio("#ffffff", theme.me!), "wit op me").toBeGreaterThanOrEqual(4.5);
		});
	}

	it("houdt de strook onder de statusbalk donker, ook in licht", () => {
		expect(luminance(light.strip ?? dark.strip!)).toBeLessThan(0.05);
	});

	it("laat de labels op de kaarten van Doorlopen alleen de geteste kleuren gebruiken, in donker en licht", () => {
		const tag = (side: string) => new RegExp(`\\.pwa-dk-tag\\[data-side="${side}"\\] \\{[^}]*color: var\\(--(\\w+)\\)`).exec(css)?.[1];
		expect(tag("right")).toBe("ok");
		expect(tag("left")).toBe("wa");
		for (const theme of [dark, light]) {
			expect(ratio(theme.ok!, theme.gr!)).toBeGreaterThanOrEqual(4.5);
			expect(ratio(theme.wa!, theme.gr!)).toBeGreaterThanOrEqual(4.5);
		}
	});
});
