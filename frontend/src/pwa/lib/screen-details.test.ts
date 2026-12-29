import { afterEach, describe, expect, it, vi } from "vitest";
import { collectScreenDetails, iosVersion } from "./screen-details";

afterEach(() => {
	vi.unstubAllGlobals();
	document.documentElement.removeAttribute("data-kb");
	document.documentElement.style.removeProperty("--pwa-vh");
});

const value = (label: string) => collectScreenDetails().find((detail) => detail.label === label)?.value;

describe("screen details", () => {
	it("reads the iOS version, and nothing else, from the user agent", () => {
		expect(iosVersion("Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15")).toBe("26.1");
		expect(iosVersion("Mozilla/5.0 (iPhone; CPU iPhone OS 18_6_2 like Mac OS X)")).toBe("18.6.2");
		expect(iosVersion("Mozilla/5.0 (Windows NT 10.0)")).toBe("onbekend");
	});

	it("lists every value the owner needs for one screenshot", () => {
		const labels = collectScreenDetails().map((detail) => detail.label);
		for (const label of ["Geopend als", "iOS-versie", "Hoogte van de pagina", "Hoogte van het zichtbare deel", "Bovenkant van het zichtbare deel", "100vh", "100dvh", "100lvh", "Hoogte van het scherm", "Veilig gebied boven", "Veilig gebied onder", "Toetsenbord"]) {
			expect(labels).toContain(label);
		}
	});

	it("says whether it runs as the installed app or in a tab, and whether the keyboard flag is on", () => {
		expect(value("Geopend als")).toBe("tabblad in de browser");
		vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X)", standalone: true });
		expect(value("Geopend als")).toBe("app op het beginscherm");
		expect(value("iOS-versie")).toBe("26.1");
		expect(value("Toetsenbord")).toBe("uit");
		document.documentElement.setAttribute("data-kb", "");
		document.documentElement.style.setProperty("--pwa-vh", "932px");
		expect(value("Toetsenbord")).toBe("aan");
		expect(value("Hoogtecorrectie")).toBe("932px");
	});

	it("holds no address or machine name", () => {
		const text = collectScreenDetails().map((detail) => `${detail.label} ${detail.value}`).join("\n");
		expect(text).not.toContain(window.location.host || "\u0000");
		expect(text).not.toMatch(/https?:|\d+\.\d+\.\d+\.\d+/);
	});
});
