import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const read = (relative: string) => readFileSync(join(here, relative), "utf8");

describe("the installable shell", () => {
	const html = read("index.html");

	it("asks iOS for a full-screen app with room for the notch", () => {
		expect(html).toContain('name="apple-mobile-web-app-capable" content="yes"');
		expect(html).toContain('name="apple-mobile-web-app-status-bar-style"');
		expect(html).toContain("viewport-fit=cover");
		expect(html).toContain('rel="apple-touch-icon"');
		expect(html).toContain('rel="manifest"');
	});

	it("has a manifest of a standalone, dark app with the icons iOS and Android use", () => {
		const manifest = JSON.parse(read("public/manifest.webmanifest")) as {
			name: string;
			display: string;
			start_url: string;
			scope: string;
			theme_color: string;
			icons: { src: string; sizes: string }[];
		};
		expect(manifest.name).toBe("Ayo");
		// A stable identity, so a later change of start_url does not make iOS and Chrome see a second app.
		expect((manifest as unknown as { id: string }).id).toBe("./");
		expect((manifest as unknown as { lang: string }).lang).toBe("nl");
		expect(manifest.display).toBe("standalone");
		// Relative, so it works at /m/ on a LAN address and behind a reverse proxy.
		expect(manifest.start_url.startsWith("/")).toBe(false);
		expect(manifest.scope.startsWith("/")).toBe(false);
		expect(manifest.icons.map((icon) => icon.sizes)).toEqual(expect.arrayContaining(["192x192", "512x512"]));
		for (const icon of manifest.icons) expect(icon.src.startsWith("/")).toBe(false);
	});

	it("is in Dutch and keeps the strip under the status bar dark in both themes", () => {
		const html = read("index.html");
		expect(html).toContain('<html lang="nl">');
		const colors = [...html.matchAll(/name="theme-color" content="(#[0-9a-f]{6})"/gi)].map((match) => match[1]);
		expect(colors.length).toBeGreaterThan(0);
		expect(new Set(colors).size).toBe(1);
	});

	it("has the 180px touch icon iPhone uses", () => {
		const png = readFileSync(join(here, "public/icons/apple-touch-icon.png"));
		expect(png.readUInt32BE(16)).toBe(180);
		expect(png.readUInt32BE(20)).toBe(180);
	});

	it("keeps the service worker to the app's own files and off the API", () => {
		const worker = read("public/sw.js");
		expect(worker).toContain('request.method !== "GET"');
		expect(worker).toContain('"/api/"');
		expect(worker).toContain("scopePath");
		// It never stores a response for a path outside its own folder.
		expect(worker).not.toMatch(/\/api\/v1/);
	});
});

describe("the phone app build", () => {
	it("is always a production build, whatever NODE_ENV the caller has", () => {
		const script = readFileSync(join(here, "../../scripts/build-phone-app.mjs"), "utf8");
		expect(script).toContain('NODE_ENV: "production"');
		expect(script).toContain("env: phoneBuildEnv()");
		expect(script).toContain('"--mode", "production"');
	});
});
